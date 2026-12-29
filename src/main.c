#include "internal.h"
#include <errno.h>
#include <inttypes.h>

int serve(CodeMap *map, unsigned short port);

static const char *methods[] = {"graph", "map", "find", "show", "source", "deps", "callers", "references"};
static bool known(const char *method) {
    for (size_t i = 0; i < sizeof methods / sizeof methods[0]; i++)
        if (!strcmp(method, methods[i]))
            return true;
    return false;
}
static json_object *rpc_error(json_object *out, int code, const char *message) {
    json_object *err = json_object_new_object();
    json_object_object_add(err, "code", json_object_new_int(code));
    json_object_object_add(err, "message", json_object_new_string(message));
    json_object_object_add(out, "error", err);
    return out;
}
static json_object *request(CodeMap *m, json_object *req) {
    json_object *out = json_object_new_object(), *id = NULL;
    bool valid = json_object_is_type(req, json_type_object);
    bool has_id = valid && json_object_object_get_ex(req, "id", &id);
    json_object_object_add(out, "jsonrpc", json_object_new_string("2.0"));
    json_object_object_add(out, "id", json_object_get(id));
    if (!valid)
        return rpc_error(out, -32600, "Invalid Request");
    json_object *version = json_object_object_get(req, "jsonrpc"),
                *method = json_object_object_get(req, "method");
    json_object *params = json_object_object_get(req, "params");
    if (!json_object_is_type(version, json_type_string) || strcmp(json_object_get_string(version), "2.0") ||
        !json_object_is_type(method, json_type_string))
        return rpc_error(out, -32600, "Invalid Request");
    if (!has_id) {
        json_object_put(out);
        return NULL;
    }
    const char *name = json_object_get_string(method);
    if (!known(name))
        return rpc_error(out, -32601, "Method not found");
    if (params && !json_object_is_type(params, json_type_object))
        return rpc_error(out, -32602, "Use named parameters");
    if (!strcmp(name, "map") && cm_index(m, &(IndexStats){0}))
        return rpc_error(out, -32603, cm_error(m));
    json_object *result = cm_query(m, name, params);
    if (!result)
        return rpc_error(out, -32602, cm_error(m));
    json_object_object_add(out, "result", result);
    return out;
}
json_object *rpc(CodeMap *m, const char *body) {
    enum json_tokener_error error;
    json_object *req = json_tokener_parse_verbose(body, &error), *answer;
    if (error != json_tokener_success) {
        answer = json_object_new_object();
        json_object_object_add(answer, "jsonrpc", json_object_new_string("2.0"));
        json_object_object_add(answer, "id", NULL);
        rpc_error(answer, -32700, "Parse error");
    } else if (json_object_is_type(req, json_type_array) && json_object_array_length(req)) {
        answer = json_object_new_array();
        for (size_t i = 0; i < json_object_array_length(req); i++) {
            json_object *item = request(m, json_object_array_get_idx(req, i));
            if (item)
                json_object_array_add(answer, item);
        }
        if (!json_object_array_length(answer)) {
            json_object_put(answer);
            answer = NULL;
        }
    } else
        answer = request(m, req);
    json_object_put(req);
    return answer;
}
static int usage(void) {
    fputs("Usage: codemap index|graph|map|rpc|stream PROJECT\n"
          "       codemap serve PROJECT [PORT]\n"
          "       codemap find PROJECT QUERY\n"
          "       codemap show|source|deps|callers|references PROJECT SYMBOL_ID\n",
          stderr);
    return 2;
}
static void emit(CodeMap *m, json_object *out) {
    if (!out) {
        out = json_object_new_object();
        json_object_object_add(out, "error", json_object_new_string(cm_error(m)));
    }
    puts(json_object_to_json_string_ext(out, JSON_C_TO_STRING_PLAIN));
    fflush(stdout);
    json_object_put(out);
}

static int stream(CodeMap *m) {
    IndexStats stats;
    json_object *initial = cm_index(m, &stats) ? NULL : file_map(m, true, NULL, false);
    if (!initial) {
        emit(m, NULL);
        return 1;
    }
    emit(m, initial);
    char *line = NULL;
    size_t size = 0;
    ssize_t len;
    json_tokener *parser = json_tokener_new();
    json_tokener_set_flags(parser, JSON_TOKENER_STRICT | JSON_TOKENER_VALIDATE_UTF8);
    while ((len = getline(&line, &size, stdin)) >= 0) {
        json_tokener_reset(parser);
        json_object *req = len <= INT32_MAX ? json_tokener_parse_ex(parser, line, (int)len) : NULL;
        json_object *path, *text, *out = NULL;
        if (json_object_is_type(req, json_type_object) && json_tokener_get_parse_end(parser) == (size_t)len &&
            json_object_object_get_ex(req, "path", &path) && json_object_is_type(path, json_type_string) &&
            strlen(json_object_get_string(path)) == (size_t)json_object_get_string_len(path) &&
            json_object_object_get_ex(req, "text", &text) && (!text || json_object_is_type(text, json_type_string)))
            out = update_file(m, json_object_get_string(path), json_object_get_string(text),
                              json_object_get_string_len(text));
        else
            fail(m, "Expected {path: string, text: string or null}");
        emit(m, out);
        json_object_put(req);
    }
    json_tokener_free(parser);
    free(line);
    return 0;
}

static int run(CodeMap *m, const char *method, const char *arg) {
    IndexStats stats;
    if (cm_index(m, &stats)) {
        fprintf(stderr, "Index: %s\n", cm_error(m));
        return 1;
    }
    if (!strcmp(method, "index")) {
        printf("{\"files\":%d,\"parsed\":%d,\"removed\":%d,\"resolved\":%d}\n", stats.files, stats.parsed,
               stats.removed, stats.resolved);
        return 0;
    }
    if (!strcmp(method, "serve")) {
        char *end = NULL;
        long port = arg ? strtol(arg, &end, 10) : 0;
        if (port < 0 || port > 65535 || (end && *end))
            return usage();
        return serve(m, (unsigned short)port);
    }
    if (!strcmp(method, "rpc")) {
        char *line = NULL;
        size_t size = 0;
        while (getline(&line, &size, stdin) >= 0) {
            json_object *out = rpc(m, line);
            if (out)
                emit(m, out);
        }
        free(line);
        return 0;
    }
    json_object *params = json_object_new_object();
    if (arg) {
        if (!strcmp(method, "find"))
            json_object_object_add(params, "query", json_object_new_string(arg));
        else {
            char *end;
            errno = 0;
            intmax_t id = strtoimax(arg, &end, 10);
            if (errno || *end || id < 1) {
                json_object_put(params);
                return usage();
            }
            json_object_object_add(params, "id", json_object_new_int64(id));
        }
    }
    json_object *result = cm_query(m, method, params);
    json_object_put(params);
    if (!result) {
        fprintf(stderr, "%s\n", cm_error(m));
        return 1;
    }
    puts(json_object_to_json_string_ext(result, JSON_C_TO_STRING_PLAIN));
    json_object_put(result);
    return 0;
}
int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--version")) {
        puts("codemap " CODEMAP_VERSION);
        return 0;
    }
    if (argc < 3 || argc > 4)
        return usage();
    if (argc == 3 && !strcmp(argv[1], "watch"))
        return watch_project(argv[2]);
    bool server = !strcmp(argv[1], "serve");
    bool live = !strcmp(argv[1], "stream");
    bool noarg = live || !strcmp(argv[1], "map") || !strcmp(argv[1], "index") ||
                 !strcmp(argv[1], "graph") || !strcmp(argv[1], "rpc");
    if (!server && ((!noarg && !known(argv[1])) || argc != (noarg ? 3 : 4)))
        return usage();
    CodeMap *m = cm_open(argv[2], live ? ":memory:" : NULL);
    if (!m) {
        if (live) {
            puts("{\"error\":\"Cannot open project\"}");
            return 1;
        }
        fprintf(stderr, "Cannot open project or cache for %s\n", argv[2]);
        return 1;
    }
    int rc = live ? stream(m) : run(m, argv[1], argv[3]);
    cm_close(m);
    return rc;
}
