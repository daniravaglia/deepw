#include "internal.h"
#include <arpa/inet.h>
#include <fcntl.h>
#include <microhttpd.h>
#include <signal.h>
#include <sys/stat.h>
#include <unistd.h>

json_object *rpc(CodeMap *m, const char *body);
typedef struct {
    CodeMap *map;
    char host[64];
} Server;
typedef struct {
    char *data;
    size_t length;
    bool oversized;
} Body;
static enum MHD_Result reply(struct MHD_Connection *c, unsigned code, struct MHD_Response *response,
                             const char *type) {
    if (!response)
        return MHD_NO;
    MHD_add_response_header(response, "Content-Type", type);
    MHD_add_response_header(response, "Cache-Control", "no-store");
    MHD_add_response_header(response, "X-Content-Type-Options", "nosniff");
    MHD_add_response_header(
        response, "Content-Security-Policy",
        "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    enum MHD_Result result = MHD_queue_response(c, code, response);
    MHD_destroy_response(response);
    return result;
}
static enum MHD_Result empty(struct MHD_Connection *c, unsigned code) {
    return reply(c, code, MHD_create_response_from_buffer(0, NULL, MHD_RESPMEM_PERSISTENT), "text/plain");
}
static enum MHD_Result asset(struct MHD_Connection *c, const char *path, const char *type) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return empty(c, 404);
    struct stat st;
    if (fstat(fd, &st)) {
        close(fd);
        return empty(c, 500);
    }
    struct MHD_Response *response = MHD_create_response_from_fd64(st.st_size, fd);
    if (!response)
        close(fd);
    return reply(c, 200, response, type);
}
static void completed(void *cls, struct MHD_Connection *c, void **state,
                      enum MHD_RequestTerminationCode why) {
    (void)cls;
    (void)c;
    (void)why;
    Body *b = *state;
    if (b) {
        free(b->data);
        free(b);
    }
}
static enum MHD_Result handle(void *cls, struct MHD_Connection *c, const char *url, const char *method,
                              const char *version, const char *data, size_t *size, void **state) {
    (void)version;
    Server *server = cls;
    const char *host = MHD_lookup_connection_value(c, MHD_HEADER_KIND, "Host");
    const char *origin = MHD_lookup_connection_value(c, MHD_HEADER_KIND, "Origin");
    if (!host || strcmp(host, server->host) ||
        (origin && (strncmp(origin, "http://", 7) || strcmp(origin + 7, host))))
        return empty(c, 403);
    if (!strcmp(method, "GET")) {
        if (!strcmp(url, "/"))
            return asset(c, WEB_DIR "/atlas.html", "text/html; charset=utf-8");
        if (!strcmp(url, "/atlas.js"))
            return asset(c, WEB_DIR "/atlas.js", "text/javascript; charset=utf-8");
        if (!strcmp(url, "/spatial.js"))
            return asset(c, WEB_DIR "/spatial.js", "text/javascript; charset=utf-8");
        if (!strcmp(url, "/atlas.css"))
            return asset(c, WEB_DIR "/atlas.css", "text/css; charset=utf-8");
        if (!strcmp(url, "/source.html"))
            return asset(c, WEB_DIR "/source.html", "text/html; charset=utf-8");
        if (!strcmp(url, "/source.js"))
            return asset(c, WEB_DIR "/source.js", "text/javascript; charset=utf-8");
        if (!strcmp(url, "/source.css"))
            return asset(c, WEB_DIR "/source.css", "text/css; charset=utf-8");
        return empty(c, 404);
    }
    if (strcmp(method, "POST") || strcmp(url, "/rpc"))
        return empty(c, 404);
    const char *type = MHD_lookup_connection_value(c, MHD_HEADER_KIND, "Content-Type");
    if (!type || strncasecmp(type, "application/json", 16))
        return empty(c, 415);
    Body *b = *state;
    if (!b) {
        *state = calloc(1, sizeof(Body));
        return *state ? MHD_YES : MHD_NO;
    }
    if (*size) {
        if (*size > 65536 - b->length)
            b->oversized = true;
        if (!b->oversized) {
            char *buf = realloc(b->data, b->length + *size + 1);
            if (!buf)
                return MHD_NO;
            b->data = buf;
            memcpy(buf + b->length, data, *size);
            b->length += *size;
            buf[b->length] = 0;
        }
        *size = 0;
        return MHD_YES;
    }
    if (b->oversized)
        return empty(c, 413);
    json_object *out = rpc(server->map, b->data ? b->data : "");
    if (!out)
        return empty(c, 204);
    const char *json = json_object_to_json_string_ext(out, JSON_C_TO_STRING_PLAIN);
    struct MHD_Response *response =
        MHD_create_response_from_buffer(strlen(json), (void *)json, MHD_RESPMEM_MUST_COPY);
    json_object_put(out);
    return reply(c, 200, response, "application/json");
}
int serve(CodeMap *map, unsigned short port) {
    Server server = {.map = map};
    struct sockaddr_in addr = {
        .sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGINT);
    sigaddset(&mask, SIGTERM);
    sigprocmask(SIG_BLOCK, &mask, NULL);
    struct MHD_Daemon *daemon = MHD_start_daemon(
        MHD_USE_INTERNAL_POLLING_THREAD, port, NULL, NULL, handle, &server, MHD_OPTION_SOCK_ADDR, &addr,
        MHD_OPTION_NOTIFY_COMPLETED, completed, NULL, MHD_OPTION_CONNECTION_TIMEOUT, 15u, MHD_OPTION_END);
    if (!daemon) {
        fprintf(stderr, "Cannot start HTTP server\n");
        return 1;
    }
    port = MHD_get_daemon_info(daemon, MHD_DAEMON_INFO_BIND_PORT)->port;
    snprintf(server.host, sizeof server.host, "127.0.0.1:%u", port);
    printf("http://%s/\n", server.host);
    fflush(stdout);
    int signal_number;
    sigwait(&mask, &signal_number);
    MHD_stop_daemon(daemon);
    return 0;
}
