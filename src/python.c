#include "python.h"

#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <tree_sitter/api.h>

extern const TSLanguage *tree_sitter_python(void);

typedef struct {
    const char *text;
    TSParser *parser;
    void *ctx;
    int (*symbol)(void *, const char *, const char *, const char *, int, int, int);
    int (*fact)(void *, const char *, const char *, const char *, const char *, int, int, int);
    int status;
    unsigned depth;
} Parser;

typedef struct Hidden {
    char *name;
    struct Hidden *next;
} Hidden;

typedef struct {
    const char *path, *owner;
    bool in_class;
    Hidden *hidden; /* Lambda and comprehension locals have no graph symbol. */
} Scope;

#define field(n, key) ts_node_child_by_field_name(n, key, sizeof(key) - 1)
#define children(n, i, count) for (uint32_t i = 0, count = ts_node_named_child_count(n); i < count; ++i)

static bool is(TSNode n, const char *type) { return !ts_node_is_null(n) && !strcmp(ts_node_type(n), type); }

static TSNode first(TSNode n) {
    children(n, i, count) {
        TSNode c = ts_node_named_child(n, i);
        if (!ts_node_is_extra(c))
            return c;
    }
    return (TSNode){0};
}

static int last_line(TSNode n) {
    TSPoint end = ts_node_end_point(n);
    return (int)end.row + (end.column != 0 || !end.row);
}

static void emit(Parser *p, const char *scope, TSNode n, const char *kind, const char *name,
                 const char *value) {
    if (p->status || !name || !*name)
        return;
    TSPoint at = ts_node_start_point(n);
    p->status =
        p->fact(p->ctx, scope, kind, name, value ? value : "", at.row + 1, at.column + 1, last_line(n));
}

static char *allocate(Parser *p, size_t size) {
    char *s = malloc(size);
    if (!s && !p->status)
        p->status = -1;
    return s;
}

static char *join(Parser *p, const char *prefix, const char *name) {
    size_t a = strlen(prefix), b = strlen(name);
    char *s = allocate(p, a + b + 2);
    if (s) {
        memcpy(s, prefix, a);
        if (a && prefix[a - 1] != '.')
            s[a++] = '.';
        memcpy(s + a, name, b + 1);
    }
    return s;
}

/* Build paths only out of grammar components. In particular, do not turn
 * obj.factory().run or table[key].run into a static dotted name. */
static char *append_path(Parser *p, TSNode n, char *out, unsigned depth) {
    if (depth > 512 || ts_node_is_null(n) || ts_node_is_missing(n))
        return NULL;
    if (is(n, "identifier")) {
        uint32_t start = ts_node_start_byte(n), len = ts_node_end_byte(n) - start;
        memcpy(out, p->text + start, len);
        return out + len;
    }
    if (is(n, "attribute")) {
        out = append_path(p, field(n, "object"), out, depth + 1);
        if (!out)
            return NULL;
        *out++ = '.';
        return append_path(p, field(n, "attribute"), out, depth + 1);
    }
    if (is(n, "parenthesized_expression") || is(n, "type"))
        return append_path(p, first(n), out, depth + 1);
    if (is(n, "dotted_name") || is(n, "relative_import") || is(n, "import_prefix") || is(n, "member_type")) {
        for (uint32_t i = 0, count = ts_node_child_count(n); i < count; ++i) {
            TSNode c = ts_node_child(n, i);
            if (ts_node_is_extra(c))
                continue;
            if (is(c, "."))
                *out++ = '.';
            else if (!(out = append_path(p, c, out, depth + 1)))
                return NULL;
        }
        return out;
    }
    return NULL;
}

static char *path(Parser *p, TSNode n, bool constructor) {
    if (p->status || ts_node_is_null(n) || ts_node_has_error(n))
        return NULL;
    if (!is(n, "identifier") && !is(n, "attribute") && !is(n, "dotted_name") && !is(n, "relative_import") &&
        !is(n, "member_type") && !is(n, "parenthesized_expression"))
        return NULL;
    char *s = allocate(p, (size_t)ts_node_end_byte(n) - ts_node_start_byte(n) + 3);
    if (!s)
        return NULL;
    char *end = append_path(p, n, s, 0);
    if (!end || end == s) {
        free(s);
        return NULL;
    }
    if (constructor) {
        *end++ = '(';
        *end++ = ')';
    }
    *end = 0;
    return s;
}

static void imports(Parser *p, Scope scope, TSNode n) {
    TSNode module = field(n, "module_name");
    char *prefix = path(p, module, false);
    if (!ts_node_is_null(module) && !prefix)
        return;
    children(n, i, count) {
        if (p->status)
            break;
        TSNode item = ts_node_named_child(n, i);
        if (ts_node_eq(item, module))
            continue;
        if (is(item, "wildcard_import")) {
            emit(p, scope.path, module, "imports", prefix, prefix);
            continue;
        }
        bool aliased = is(item, "aliased_import");
        if (!aliased && !is(item, "dotted_name"))
            continue;
        TSNode source = aliased ? field(item, "name") : item;
        char *name = path(p, source, false);
        if (!name)
            continue;
        char *alias = aliased ? path(p, field(item, "alias"), false) : NULL;
        if (prefix || aliased) {
            char *target = prefix ? join(p, prefix, name) : name;
            emit(p, scope.path, item, "import", aliased ? alias : name, target);
            if (prefix)
                free(target);
        } else {
            /* import a.b loads a.b but binds only a. */
            char *dot = strchr(name, '.');
            if (dot) {
                emit(p, scope.path, item, "imports", name, name);
                *dot = 0;
            }
            emit(p, scope.path, item, "import", name, name);
        }
        free(alias);
        free(name);
    }
    free(prefix);
}

static void visit(Parser *, Scope, TSNode);

static bool hidden(Scope s, const char *name) {
    size_t len = strcspn(name, ".");
    for (Hidden *h = s.hidden; h; h = h->next)
        if (strlen(h->name) == len && !memcmp(h->name, name, len))
            return true;
    return false;
}

static bool expression(Parser *p, Scope s, TSNode n, const char *kind) {
    char *name = path(p, n, false);
    if (!name)
        return false;
    if (!hidden(s, name))
        emit(p, s.path, n, kind, name, "");
    free(name);
    return true;
}

static TSNode base_type(TSNode n) {
    while (is(n, "type") || is(n, "parenthesized_expression"))
        n = first(n);
    if (is(n, "generic_type"))
        return first(n);
    if (is(n, "subscript"))
        return field(n, "value");
    return n;
}

/* A quoted forward reference is code only in an annotation. Require a
 * single unescaped string containing exactly one dotted expression. */
static char *annotation(Parser *p, Scope s, TSNode type) {
    if (p->status || ts_node_is_null(type))
        return NULL;
    TSNode base = base_type(type);
    if (!is(base, "string")) {
        char *name = path(p, base, false);
        if (name && ts_node_eq(base, first(type)))
            emit(p, s.path, base, "references", name, "");
        else
            visit(p, s, type);
        return name;
    }
    visit(p, s, type);
    if (p->status || ts_node_named_child_count(base) != 3)
        return NULL;
    TSNode content = ts_node_named_child(base, 1);
    if (!is(content, "string_content") || ts_node_named_child_count(content))
        return NULL;
    uint32_t start = ts_node_start_byte(content);
    Parser nested = {.text = p->text + start};
    TSTree *tree = ts_parser_parse_string(p->parser, NULL, nested.text, ts_node_end_byte(content) - start);
    if (!tree) {
        p->status = -1;
        return NULL;
    }
    TSNode root = ts_tree_root_node(tree);
    char *name = NULL;
    if (!ts_node_has_error(root) && ts_node_named_child_count(root) == 1) {
        TSNode stmt = first(root);
        if (is(stmt, "expression_statement") && ts_node_named_child_count(stmt) == 1)
            name = path(&nested, first(stmt), false);
    }
    ts_tree_delete(tree);
    p->status = nested.status;
    emit(p, s.path, content, "references", name, "");
    return name;
}

static const char *receiver_field(const char *name) {
    if (!name || (strncmp(name, "self.", 5) && strncmp(name, "cls.", 4)))
        return NULL;
    const char *attr = strchr(name, '.') + 1;
    return strchr(attr, '.') ? NULL : attr;
}

static char *field_source(Parser *p, Scope s, TSNode left, TSNode right) {
    if (!s.owner || !is(left, "attribute") || !is(right, "identifier"))
        return NULL;
    char *name = path(p, left, false);
    bool field_target = receiver_field(name) != NULL;
    free(name);
    if (!field_target || ts_node_is_missing(right))
        return NULL;
    size_t len = strlen(s.path);
    uint32_t start = ts_node_start_byte(right), size = ts_node_end_byte(right) - start;
    char *value = allocate(p, len + size + 3);
    if (value) {
        value[0] = '=';
        memcpy(value + 1, s.path, len);
        value[len + 1] = ':';
        memcpy(value + len + 2, p->text + start, size);
        value[len + size + 2] = 0;
    }
    return value;
}

static void bind(Parser *p, Scope *s, TSNode target, const char *value, bool local) {
    if (p->status || ts_node_is_null(target))
        return;
    if (is(target, "identifier") || is(target, "attribute")) {
        char *name = path(p, target, false);
        if (!name)
            return;
        if (is(target, "attribute")) {
            const char *attr = receiver_field(name);
            if (s->owner && attr)
                emit(p, s->owner, field(target, "attribute"), "bind", attr, value);
            else
                visit(p, *s, field(target, "object"));
        } else if (local) {
            Hidden *h = malloc(sizeof(*h));
            if (!h)
                p->status = -1;
            else {
                *h = (Hidden){name, s->hidden};
                s->hidden = h;
                return;
            }
        } else
            emit(p, s->path, target, "bind", name, value);
        free(name);
    } else if (is(target, "subscript"))
        visit(p, *s, target);
    else {
        if (++p->depth > 512)
            p->status = -1;
        children(target, i, count) {
            if (p->status)
                break;
            bind(p, s, ts_node_named_child(target, i), NULL, local);
        }
        --p->depth;
    }
}

static void parameters(Parser *p, Scope *s, TSNode params, bool local) {
    if (ts_node_is_null(params))
        return;
    Scope outer = *s;
    children(params, i, count) {
        if (p->status)
            break;
        TSNode param = ts_node_named_child(params, i);
        TSNode type = field(param, "type"), value = field(param, "value");
        TSNode name = field(param, "name");
        if (ts_node_is_null(name))
            name = is(param, "typed_parameter") ? first(param) : param;
        char *hint = annotation(p, outer, type);
        visit(p, outer, value);
        bind(p, s, name, hint, local);
        free(hint);
    }
}

static void definition(Parser *p, Scope outer, TSNode n, TSNode decorated) {
    char *name = path(p, field(n, "name"), false);
    if (!name)
        return;
    bool cls = is(n, "class_definition");
    const char *kind = cls ? "class" : outer.in_class ? "method" : "function";
    TSPoint at = ts_node_start_point(n);
    p->status = p->symbol(p->ctx, outer.path, name, kind, at.row + 1, at.column + 1, last_line(n));
    char *full = p->status ? NULL : join(p, outer.path, name);
    free(name);
    if (!full)
        return;
    Scope s = {full, cls ? full : outer.owner, cls, outer.hidden};
    if (!ts_node_is_null(decorated)) {
        children(decorated, i, count) {
            TSNode c = ts_node_named_child(decorated, i);
            if (is(c, "decorator"))
                visit(p, s, c);
        }
    }
    TSNode bases = field(n, "superclasses");
    if (!ts_node_is_null(bases)) {
        children(bases, i, count) {
            if (p->status)
                break;
            TSNode b = ts_node_named_child(bases, i), base = base_type(b);
            if (!expression(p, s, base, "inherits"))
                visit(p, s, b);
            else if (is(b, "subscript")) {
                children(b, j, total) {
                    TSNode arg = ts_node_named_child(b, j);
                    if (!ts_node_eq(arg, base))
                        visit(p, s, arg);
                }
            }
        }
    }
    parameters(p, &s, field(n, "parameters"), false);
    free(annotation(p, s, field(n, "return_type")));
    visit(p, s, field(n, "body"));
    free(full);
}

static void anonymous(Parser *p, Scope s, TSNode n) {
    Hidden *before = s.hidden;
    if (is(n, "lambda"))
        parameters(p, &s, field(n, "parameters"), true);
    else {
        children(n, i, count) {
            if (p->status)
                break;
            TSNode c = ts_node_named_child(n, i);
            if (is(c, "for_in_clause")) {
                visit(p, s, field(c, "right"));
                bind(p, &s, field(c, "left"), NULL, true);
            } else if (is(c, "if_clause"))
                visit(p, s, c);
        }
    }
    visit(p, s, field(n, "body"));
    while (s.hidden != before) {
        Hidden *h = s.hidden;
        s.hidden = h->next;
        free(h->name);
        free(h);
    }
}

static void walk(Parser *p, Scope s, TSNode n) {
    const char *t = ts_node_type(n);
#define kind(k) (!strcmp(t, k))
    if (kind("import_statement") || kind("import_from_statement")) {
        imports(p, s, n);
    } else if (kind("future_import_statement") || kind("global_statement") || kind("nonlocal_statement")) {
        return;
    } else if (kind("decorated_definition")) {
        TSNode def = field(n, "definition");
        if (!ts_node_is_null(def))
            definition(p, s, def, n);
    } else if (kind("class_definition") || kind("function_definition")) {
        definition(p, s, n, (TSNode){0});
    } else if (kind("lambda") || kind("generator_expression") || kind("list_comprehension") ||
               kind("set_comprehension") || kind("dictionary_comprehension")) {
        anonymous(p, s, n);
    } else if (kind("call")) {
        TSNode fn = field(n, "function");
        if (!expression(p, s, fn, "calls"))
            visit(p, s, fn);
        visit(p, s, field(n, "arguments"));
    } else if (kind("keyword_argument")) {
        visit(p, s, field(n, "value"));
    } else if (kind("identifier") || kind("attribute") || kind("member_type") || kind("dotted_name")) {
        if (!expression(p, s, n, "references") && kind("attribute"))
            visit(p, s, field(n, "object"));
    } else if (kind("assignment") || kind("augmented_assignment") || kind("named_expression")) {
        bool named = kind("named_expression");
        TSNode left = named ? field(n, "name") : field(n, "left");
        TSNode right = named ? field(n, "value") : field(n, "right");
        TSNode type = field(n, "type");
        char *value = annotation(p, s, type);
        visit(p, s, right);
        while (is(right, "assignment") || is(right, "parenthesized_expression"))
            right = is(right, "assignment") ? field(right, "right") : first(right);
        if (!p->status && ts_node_is_null(type) && !kind("augmented_assignment")) {
            if (is(right, "call"))
                value = path(p, field(right, "function"), true);
            else
                value = field_source(p, s, left, right);
        }
        bind(p, &s, left, value, false);
        free(value);
    } else if (kind("for_statement")) {
        visit(p, s, field(n, "right"));
        bind(p, &s, field(n, "left"), NULL, false);
        visit(p, s, field(n, "body"));
        visit(p, s, field(n, "alternative"));
    } else if (kind("delete_statement")) {
        bind(p, &s, n, NULL, false);
    } else {
        TSNode alias = (kind("as_pattern") || kind("except_clause")) ? field(n, "alias") : (TSNode){0};
        children(n, i, count) {
            if (p->status)
                break;
            TSNode c = ts_node_named_child(n, i);
            if (ts_node_eq(c, alias))
                bind(p, &s, c, NULL, false);
            else
                visit(p, s, c);
        }
    }
#undef kind
}

static void visit(Parser *p, Scope s, TSNode n) {
    if (p->status || ts_node_is_null(n) || ts_node_is_extra(n) || ts_node_is_missing(n))
        return;
    if (++p->depth > 512)
        p->status = -1;
    else
        walk(p, s, n);
    --p->depth;
}

int python_parse(const char *text, size_t length, void *ctx,
                 int (*symbol)(void *, const char *, const char *, const char *, int, int, int),
                 int (*fact)(void *, const char *, const char *, const char *, const char *, int, int, int)) {
    if (length > UINT32_MAX)
        return -1;
    TSParser *parser = ts_parser_new();
    if (!parser)
        return -1;
    TSTree *tree = NULL;
    if (ts_parser_set_language(parser, tree_sitter_python()))
        tree = ts_parser_parse_string(parser, NULL, text, (uint32_t)length);
    Parser p = {.text = text, .parser = parser, .ctx = ctx, .symbol = symbol, .fact = fact};
    if (tree) {
        visit(&p, (Scope){.path = ""}, ts_tree_root_node(tree));
        ts_tree_delete(tree);
    } else
        p.status = -1;
    ts_parser_delete(parser);
    return p.status;
}
