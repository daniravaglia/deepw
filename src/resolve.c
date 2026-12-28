#include "internal.h"

// Track even failed lookups. A new definition can resolve an old call or
// shadow a previously valid one without changing the importing source file.
typedef struct {
    CodeMap *map;
    const char *path;
    sqlite3_stmt *lookup, *watch, *binding, *base, *edge;
    int budget;
} Resolver;
typedef enum { NONE, MODULE, PACKAGE, CLASS, FUNCTION, METHOD, AMBIGUOUS } Kind;
typedef struct {
    int64_t id;
    Kind kind;
} Symbol;
static void strparam(sqlite3_stmt *st, int i, const char *str) {
    sqlite3_bind_text(st, i, str, -1, SQLITE_STATIC);
}
static void reset(sqlite3_stmt *st) {
    sqlite3_reset(st);
    sqlite3_clear_bindings(st);
}
static Symbol lookup(Resolver *r, const char *q) {
    Symbol result = {0};
    if (!q || !*q)
        return result;
    strparam(r->watch, 1, r->path);
    strparam(r->watch, 2, q);
    if (finish(r->map, r->watch))
        return result;
    strparam(r->lookup, 1, q);
    if (sqlite3_step(r->lookup) == SQLITE_ROW) {
        result.id = sqlite3_column_int64(r->lookup, 0);
        const char *kind = TEXT(r->lookup, 1);
        result.kind = !strcmp(kind, "class")     ? CLASS
                      : !strcmp(kind, "method")  ? METHOD
                      : !strcmp(kind, "module")  ? MODULE
                      : !strcmp(kind, "package") ? PACKAGE
                                                 : FUNCTION;
        if (sqlite3_step(r->lookup) == SQLITE_ROW)
            result = (Symbol){0, AMBIGUOUS};
    }
    reset(r->lookup);
    return result;
}
static bool up(char *q) {
    char *dot = strrchr(q, '.');
    if (dot)
        *dot = 0;
    return dot != NULL;
}
static char *lexical(Resolver *r, const char *scope, const char *name, int line);
static char *member(Resolver *r, const char *scope, const char *name, int line, bool *bound);

static char *imported(Resolver *r, const char *scope, const char *name) {
    if (--r->budget < 0)
        return NULL;
    char *q;
    if (*name == '.') {
        char *base = strdup(scope);
        Kind k = lookup(r, base).kind;
        while (k != PACKAGE && k != MODULE && up(base))
            k = lookup(r, base).kind;
        if (k == MODULE && !up(base)) {
            free(base);
            return NULL;
        }
        name++;
        while (*name == '.') {
            name++;
            if (!up(base)) {
                free(base);
                return NULL;
            }
        }
        q = dotted(base, name);
        free(base);
    } else
        q = strdup(name);
    Symbol sym = lookup(r, q);
    if (sym.id)
        return q;
    // An imported name may itself be re-exported by an initializer.
    char *dot = strrchr(q, '.'), *result = NULL;
    if (dot && sym.kind == NONE) {
        *dot = 0;
        bool bound = false;
        if (lookup(r, q).id)
            result = member(r, q, dot + 1, INT32_MAX, &bound);
    }
    free(q);
    return result;
}

static char *member(Resolver *r, const char *scope, const char *name, int line, bool *bound) {
    if (--r->budget < 0)
        return NULL;
    char *q = dotted(scope, name);
    Symbol direct = lookup(r, q);
    if (direct.kind != NONE) {
        *bound = true;
        if (direct.id)
            return q;
        free(q);
        return NULL;
    }
    free(q);
    Symbol owner = lookup(r, scope);
    if (!owner.id)
        return NULL;
    sqlite3_stmt *s = r->binding;
    sqlite3_bind_int64(s, 1, owner.id);
    strparam(s, 2, name);
    sqlite3_bind_int(s, 3, line);
    if (sqlite3_step(s) == SQLITE_ROW) {
        *bound = true;
        bool imp = !strcmp(TEXT(s, 0), "import");
        char *v = strdup(TEXT(s, 1));
        reset(s);
        char *target = NULL;
        if (imp)
            target = imported(r, scope, v);
        else if (*v == '=') {
            char *colon = strchr(v, ':');
            if (colon) {
                *colon = 0;
                const char *method = strrchr(v + 1, '.');
                char *context = dotted(scope, method ? method + 1 : v + 1);
                target = lexical(r, context, colon + 1, INT32_MAX);
                free(context);
            }
        } else if (*v) {
            size_t len = strlen(v);
            if (len >= 2 && !strcmp(v + len - 2, "()"))
                v[len - 2] = 0;
            target = lexical(r, scope, v, INT32_MAX);
        }
        free(v);
        if (!imp && target && lookup(r, target).kind != CLASS) {
            free(target);
            return NULL;
        }
        return target;
    }
    reset(s);
    if (owner.kind != CLASS)
        return NULL;
    // Only follow a single base; do not guess a Python MRO for multiple bases.
    s = r->base;
    sqlite3_bind_int64(s, 1, owner.id);
    char *base = NULL;
    if (sqlite3_step(s) == SQLITE_ROW) {
        base = strdup(TEXT(s, 0));
        if (sqlite3_step(s) == SQLITE_ROW) {
            free(base);
            base = NULL;
        }
    }
    reset(s);
    if (!base)
        return NULL;
    char *outer = strdup(scope), *answer = NULL;
    if (up(outer)) {
        char *parent = lexical(r, outer, base, INT32_MAX);
        if (parent)
            answer = member(r, parent, name, INT32_MAX, bound);
        free(parent);
    }
    free(outer);
    free(base);
    return answer;
}

static char *lexical(Resolver *r, const char *scope, const char *name, int line) {
    if (--r->budget < 0 || !*name)
        return NULL;
    char *parts = strdup(name), *rest = parts, *first = strsep(&rest, ".");
    char *context = strdup(scope), *value = NULL;
    bool receiver = !strcmp(first, "self") || !strcmp(first, "cls");
    bool inside_function = false;
    do {
        Symbol owner = lookup(r, context);
        if (receiver && owner.kind == CLASS && inside_function) {
            value = strdup(context);
            break;
        }
        if (!receiver && !(inside_function && owner.kind == CLASS)) {
            bool bound = false;
            value = member(r, context, first, line, &bound);
            if (bound)
                break;
        }
        if (owner.kind == MODULE || owner.kind == PACKAGE)
            break;
        inside_function |= owner.kind == FUNCTION || owner.kind == METHOD;
        line = INT32_MAX;
    } while (up(context));
    while (rest && value) {
        bool bound = false;
        char *next = member(r, value, strsep(&rest, "."), INT32_MAX, &bound);
        free(value);
        value = next;
    }
    free(context);
    free(parts);
    return value;
}

int resolve_dirty(CodeMap *m, IndexStats *stats) {
    Resolver r = {.map = m};
    r.lookup = prepare(m, "SELECT id,kind FROM nodes WHERE qualified=? LIMIT 2");
    r.watch = prepare(m, "INSERT OR IGNORE INTO watches VALUES(?,?)");
    r.binding =
        prepare(m, "SELECT f.kind,f.value FROM facts f JOIN nodes n ON n.path=f.path AND n.scope=f.scope "
                   "WHERE n.id=? AND f.name=? AND f.kind IN ('import','bind') AND f.line<=? ORDER BY f.line "
                   "DESC,f.col DESC LIMIT 1");
    r.base = prepare(m, "SELECT f.name FROM facts f JOIN nodes n ON n.path=f.path AND n.scope=f.scope WHERE "
                        "n.id=? AND f.kind='inherits' LIMIT 2");
    r.edge = prepare(m, "INSERT INTO edges VALUES(?,?,?,?,?,?,?)");
    sqlite3_stmt *rows = prepare(
        m, "SELECT n.id,n.qualified,n.path,f.kind,f.name,f.value,f.line,f.col,f.end_line FROM facts f "
           "JOIN nodes n USING(path,scope) WHERE f.path IN dirty AND f.kind!='bind'");
    sqlite3_stmt *count = prepare(m, "SELECT count(*) FROM files WHERE path IN dirty AND text IS NOT NULL");
    if (*m->error)
        goto done;
    if (sqlite3_step(count) == SQLITE_ROW)
        stats->resolved = sqlite3_column_int(count, 0);
    int rc;
    while ((rc = sqlite3_step(rows)) == SQLITE_ROW) {
        r.path = TEXT(rows, 2);
        r.budget = 96;
        const char *scope = TEXT(rows, 1), *kind = TEXT(rows, 3), *name = TEXT(rows, 4);
        char *q;
        if (!strcmp(kind, "import") || !strcmp(kind, "imports")) {
            kind = "imports";
            name = TEXT(rows, 5);
            q = imported(&r, scope, name);
        } else if (!strcmp(kind, "inherits")) {
            char *outer = strdup(scope);
            q = up(outer) ? lexical(&r, outer, name, sqlite3_column_int(rows, 6)) : NULL;
            free(outer);
        } else
            q = lexical(&r, scope, name, sqlite3_column_int(rows, 6));
        Symbol target = lookup(&r, q);
        free(q);
        if (*m->error)
            break;
        if (!strcmp(kind, "calls")) {
            if (target.kind == CLASS)
                kind = "instantiates";
            else if (target.kind != FUNCTION && target.kind != METHOD)
                target.id = 0;
        }
        if (!strcmp(kind, "inherits") && target.kind != CLASS)
            target.id = 0;
        sqlite3_bind_int64(r.edge, 1, sqlite3_column_int64(rows, 0));
        if (target.id)
            sqlite3_bind_int64(r.edge, 2, target.id);
        strparam(r.edge, 3, kind);
        strparam(r.edge, 4, name);
        for (int i = 5; i <= 7; i++)
            sqlite3_bind_int(r.edge, i, sqlite3_column_int(rows, i + 1));
        if (finish(m, r.edge))
            break;
    }
    if (rc != SQLITE_DONE && !*m->error)
        fail(m, "%s", sqlite3_errmsg(m->db));
done:
    sqlite3_finalize(r.lookup);
    sqlite3_finalize(r.watch);
    sqlite3_finalize(r.binding);
    sqlite3_finalize(r.base);
    sqlite3_finalize(r.edge);
    sqlite3_finalize(rows);
    sqlite3_finalize(count);
    return *m->error ? -1 : 0;
}
