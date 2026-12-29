#include "internal.h"
#include "python.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <openssl/sha.h>
#include <stdarg.h>
#include <sys/stat.h>
#include <unistd.h>

int fail(CodeMap *m, const char *format, ...) {
    va_list ap;
    va_start(ap, format);
    vsnprintf(m->error, sizeof m->error, format, ap);
    va_end(ap);
    return -1;
}
const char *cm_error(CodeMap *m) { return m->error; }
int sql(CodeMap *m, const char *query) {
    if (sqlite3_exec(m->db, query, NULL, NULL, NULL) == SQLITE_OK)
        return 0;
    return fail(m, "%s", sqlite3_errmsg(m->db));
}
sqlite3_stmt *prepare(CodeMap *m, const char *query) {
    sqlite3_stmt *s = NULL;
    if (sqlite3_prepare_v2(m->db, query, -1, &s, NULL) != SQLITE_OK)
        fail(m, "%s", sqlite3_errmsg(m->db));
    return s;
}
int finish(CodeMap *m, sqlite3_stmt *s) {
    int rc = sqlite3_step(s);
    sqlite3_reset(s);
    sqlite3_clear_bindings(s);
    return rc == SQLITE_DONE ? 0 : fail(m, "%s", sqlite3_errmsg(m->db));
}
char *dotted(const char *scope, const char *name) {
    char *result = NULL;
    if (asprintf(&result, "%s%s%s", scope, *scope && *name ? "." : "", name) < 0)
        abort();
    return result;
}
static char *join(const char *a, const char *b) {
    char *s = NULL;
    if (asprintf(&s, "%s%s%s", a, *a ? "/" : "", b) < 0)
        abort();
    return s;
}
static char *cache_path(const char *root) {
    const char *base = getenv("XDG_CACHE_HOME");
    bool use_xdg = base && *base == '/';
    if (!use_xdg)
        base = getenv("HOME");
    if (!base || !*base)
        return NULL;
    char *dir = join(base, use_xdg ? "codemap" : ".cache/codemap");
    for (char *p = dir + 1;; p++) {
        if (*p && *p != '/')
            continue;
        char saved = *p;
        *p = 0;
        if (mkdir(dir, 0700) && errno != EEXIST) {
            free(dir);
            return NULL;
        }
        if (!saved)
            break;
        *p = saved;
    }
    unsigned char hash[SHA256_DIGEST_LENGTH];
    SHA256((const unsigned char *)root, strlen(root), hash);
    char name[80];
    for (size_t i = 0; i < sizeof hash; i++)
        sprintf(name + 2 * i, "%02x", hash[i]);
    strcat(name, ".sqlite");
    char *path = join(dir, name);
    free(dir);
    return path;
}

static const char schema[] =
    "PRAGMA foreign_keys=ON;"
    "CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, module TEXT, text TEXT);"
    "CREATE TABLE IF NOT EXISTS nodes(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT REFERENCES files ON "
    "DELETE CASCADE,"
    " scope TEXT, name TEXT, qualified TEXT, parent_q TEXT, kind TEXT, line INT, col INT, end_line INT, "
    "UNIQUE(path,scope));"
    "CREATE INDEX IF NOT EXISTS qualified ON nodes(qualified);"
    "CREATE INDEX IF NOT EXISTS children ON nodes(parent_q);"
    "CREATE TABLE IF NOT EXISTS facts(path TEXT REFERENCES files ON DELETE CASCADE, scope TEXT, kind TEXT, "
    "name TEXT, value TEXT, line INT, col INT, end_line INT);"
    "CREATE INDEX IF NOT EXISTS bindings ON facts(path,scope,name,kind);"
    "CREATE TABLE IF NOT EXISTS edges(source INTEGER REFERENCES nodes ON DELETE CASCADE, target INTEGER "
    "REFERENCES nodes ON DELETE SET NULL,"
    " kind TEXT, name TEXT, line INT, col INT, end_line INT);"
    "CREATE INDEX IF NOT EXISTS outgoing ON edges(source);"
    "CREATE INDEX IF NOT EXISTS incoming ON edges(target);"
    "CREATE TABLE IF NOT EXISTS watches(path TEXT REFERENCES files ON DELETE CASCADE, q TEXT, PRIMARY "
    "KEY(path,q)) WITHOUT ROWID;"
    "CREATE INDEX IF NOT EXISTS watchers ON watches(q);";

CodeMap *cm_open(const char *root, const char *database) {
    CodeMap *m = calloc(1, sizeof *m);
    if (!m)
        return NULL;
    m->root = realpath(root, NULL);
    if (!m->root) {
        cm_close(m);
        return NULL;
    }
    char *cache = database ? NULL : cache_path(m->root);
    if (!database && !cache) {
        cm_close(m);
        return NULL;
    }
    int rc = sqlite3_open(database ? database : cache, &m->db);
    free(cache);
    if (rc != SQLITE_OK) {
        cm_close(m);
        return NULL;
    }
    sqlite3_busy_timeout(m->db, 5000);
    if (sql(m, schema)) {
        cm_close(m);
        return NULL;
    }
    return m;
}
void cm_close(CodeMap *m) {
    if (!m)
        return;
    sqlite3_close(m->db);
    free(m->root);
    free(m);
}

typedef struct {
    CodeMap *map;
    IndexStats *stats;
    const char *path, *module;
    sqlite3_stmt *node, *fact, *seen, *same, *save, *dirty, *keep;
} Scan;

static int node(Scan *s, const char *scope, const char *name, const char *q, const char *parent,
                const char *kind, int line, int col, int end) {
    const char *fields[] = {s->path, scope, name, q, parent, kind};
    for (int i = 0; i < 6; i++)
        sqlite3_bind_text(s->node, i + 1, fields[i], -1, SQLITE_STATIC);
    sqlite3_bind_int(s->node, 7, line);
    sqlite3_bind_int(s->node, 8, col);
    sqlite3_bind_int(s->node, 9, end);
    if (finish(s->map, s->node))
        return -1;
    sqlite3_bind_text(s->keep, 1, s->path, -1, SQLITE_STATIC);
    sqlite3_bind_text(s->keep, 2, scope, -1, SQLITE_STATIC);
    return finish(s->map, s->keep);
}
static int symbol(void *ctx, const char *scope, const char *name, const char *kind, int line, int col,
                  int end) {
    Scan *s = ctx;
    char *local = dotted(scope, name), *parent = dotted(s->module, scope), *q = dotted(parent, name);
    int rc = node(s, local, name, q, parent, kind, line, col, end);
    free(local);
    free(parent);
    free(q);
    return rc;
}
static int fact(void *ctx, const char *scope, const char *kind, const char *name, const char *value, int line,
                int col, int end) {
    Scan *s = ctx;
    const char *fields[] = {s->path, scope, kind, name, value};
    for (int i = 0; i < 5; i++)
        sqlite3_bind_text(s->fact, i + 1, fields[i], -1, SQLITE_STATIC);
    sqlite3_bind_int(s->fact, 6, line);
    sqlite3_bind_int(s->fact, 7, col);
    sqlite3_bind_int(s->fact, 8, end);
    return finish(s->map, s->fact);
}

// A namespace package has a virtual __init__.py with a NULL source. Adding
// a real initializer preserves the package identity and its children.
static int save_file(Scan *s, const char *path, const char *module, const char *parent, bool package,
                     const char *text, size_t length) {
    CodeMap *m = s->map;
    if (text)
        s->stats->files++;
    s->path = path;
    s->module = module;
    int rc = -1;
    sqlite3_bind_text(s->seen, 1, path, -1, SQLITE_STATIC);
    if (finish(m, s->seen))
        goto done;
    sqlite3_bind_text(s->same, 1, path, -1, SQLITE_STATIC);
    sqlite3_bind_text(s->same, 2, module, -1, SQLITE_STATIC);
    sqlite3_bind_text(s->same, 3, text, (int)length, SQLITE_STATIC);
    int state = sqlite3_step(s->same);
    sqlite3_reset(s->same);
    sqlite3_clear_bindings(s->same);
    if (state == SQLITE_ROW) {
        rc = 0;
        goto done;
    }
    if (state != SQLITE_DONE) {
        fail(m, "%s", sqlite3_errmsg(m->db));
        goto done;
    }
    sqlite3_bind_text(s->dirty, 1, path, -1, SQLITE_STATIC);
    if (finish(m, s->dirty))
        goto done;
    sqlite3_bind_text(s->save, 1, path, -1, SQLITE_STATIC);
    sqlite3_bind_text(s->save, 2, module, -1, SQLITE_STATIC);
    sqlite3_bind_text(s->save, 3, text, (int)length, SQLITE_STATIC);
    if (finish(m, s->save))
        goto done;
    int lines = 1;
    for (size_t i = 0; i + 1 < length; i++)
        lines += text[i] == '\n';
    const char *dot = strrchr(module, '.');
    if (node(s, "", dot ? dot + 1 : module, module, parent, package ? "package" : "module", 1, 1, lines))
        goto done;
    if (text) {
        s->stats->parsed++;
        if (python_parse(text, length, s, symbol, fact)) {
            if (!*m->error)
                fail(m, "Cannot parse %s", path);
            goto done;
        }
    }
    rc = 0;
done:
    return rc;
}

static int index_file(Scan *s, const char *path, const char *module, const char *parent, bool package) {
    char *absolute = join(s->map->root, path);
    FILE *f = fopen(absolute, "rb");
    free(absolute);
    if (!f)
        return fail(s->map, "%s: %s", path, strerror(errno));
    struct stat st;
    char *text = NULL;
    if (fstat(fileno(f), &st) || st.st_size > INT32_MAX || !(text = malloc(st.st_size + 1)) ||
        fread(text, 1, st.st_size, f) != (size_t)st.st_size) {
        fclose(f);
        free(text);
        return fail(s->map, "Cannot read %s", path);
    }
    fclose(f);
    text[st.st_size] = 0;
    int rc = save_file(s, path, module, parent, package, text, st.st_size);
    free(text);
    return rc;
}

bool skip_entry(const char *name) {
    return name[0] == '.' || !strcmp(name, "__pycache__") || !strcmp(name, "node_modules") ||
           !strcmp(name, "venv") || !strcmp(name, "build") || !strcmp(name, "dist") ||
           !strcmp(name, "site-packages");
}
static int walk(Scan *s, const char *dir, const char *module, const char *parent) {
    char *absolute = join(s->map->root, dir);
    DIR *d = opendir(absolute);
    free(absolute);
    if (!d)
        return fail(s->map, "%s: %s", dir, strerror(errno));
    int before = s->stats->files, rc = 0;
    bool init = false;
    struct dirent *entry;
    while (!rc) {
        errno = 0;
        entry = readdir(d);
        if (!entry) {
            if (errno)
                rc = fail(s->map, "%s: %s", dir, strerror(errno));
            break;
        }
        const char *name = entry->d_name;
        if (skip_entry(name))
            continue;
        struct stat st;
        if (fstatat(dirfd(d), name, &st, AT_SYMLINK_NOFOLLOW)) {
            rc = fail(s->map, "%s: %s", name, strerror(errno));
            break;
        }
        char *path = join(dir, name);
        size_t len = strlen(name);
        if (S_ISDIR(st.st_mode)) {
            bool src =
                !*dir && !*module && !strcmp(name, "src") && faccessat(dirfd(d), "src/__init__.py", F_OK, 0);
            char *q = dotted(module, src ? "" : name);
            rc = walk(s, path, q, module);
            free(q);
        } else if (S_ISREG(st.st_mode) && len > 3 && !strcmp(name + len - 3, ".py")) {
            if (!strcmp(name, "__init__.py") && *module) {
                init = true;
                rc = index_file(s, path, module, parent, true);
            } else {
                char *stem = strndup(name, len - 3), *q = dotted(module, stem);
                rc = index_file(s, path, q, module, false);
                free(stem);
                free(q);
            }
        }
        free(path);
    }
    closedir(d);
    if (!rc && *module && !init && s->stats->files > before) {
        char *path = join(dir, "__init__.py");
        rc = save_file(s, path, module, parent, true, NULL, 0);
        free(path);
    }
    return rc;
}

// Mirror walk's package and src-layout rules against the overlay, not the disk.
static int overlay_file(Scan *s, const char *path, const char *prefix, bool strip_src,
                        const char *text, int length) {
    const char *relative = strip_src && !strncmp(path, "src/", 4) ? path + 4 : path;
    char *dir = strdup(relative);
    char *slash = strrchr(dir, '/');
    const char *name = slash ? slash + 1 : dir;
    bool package = !strcmp(name, "__init__.py");
    if (slash)
        *slash = 0;
    for (char *p = dir; slash && *p; p++)
        if (*p == '/')
            *p = '.';
    char *parent, *module;
    if (package) {
        module = dotted(prefix, slash ? dir : "");
        char *last = slash ? strrchr(dir, '.') : NULL;
        if (last)
            *last = 0;
        parent = slash ? dotted(prefix, last ? dir : "") : strdup("");
    } else {
        parent = dotted(prefix, slash ? dir : "");
        dir[strlen(relative) - 3] = 0;
        module = dotted(parent, name);
    }
    int rc = save_file(s, path, module, parent, package, text, length);
    free(module);
    free(parent);
    free(dir);
    return rc;
}

static int edit_overlay(Scan *s, const char *path, const char *text, int length) {
    CodeMap *m = s->map;
    sqlite3_stmt *layout = prepare(m, "SELECT EXISTS(SELECT 1 FROM files WHERE path='__init__.py' "
                                      "AND text IS NOT NULL), EXISTS(SELECT 1 FROM files WHERE "
                                      "path='src/__init__.py' AND text IS NOT NULL)");
    if (!layout || sqlite3_step(layout) != SQLITE_ROW) {
        sqlite3_finalize(layout);
        return fail(m, "%s", sqlite3_errmsg(m->db));
    }
    bool root = sqlite3_column_int(layout, 0), src = sqlite3_column_int(layout, 1);
    sqlite3_finalize(layout);
    bool old_root = root, old_strip = !root && !src;
    if (!strcmp(path, "__init__.py"))
        root = text != NULL;
    if (!strcmp(path, "src/__init__.py"))
        src = text != NULL;
    const char *prefix = root ? strrchr(m->root, '/') + 1 : "";
    bool strip = !root && !src;

    // Only a package boundary change can rename other modules. Snapshot those
    // paths before rewriting them; their sources may include unsaved edits.
    if (old_root != root || strip != old_strip) {
        sqlite3_stmt *others = prepare(m, "CREATE TEMP TABLE renamed AS SELECT * FROM files "
                                          "WHERE path!=? AND (? OR path GLOB 'src/*')");
        if (!others)
            return -1;
        sqlite3_bind_text(others, 1, path, -1, SQLITE_STATIC);
        sqlite3_bind_int(others, 2, old_root != root);
        int rc = finish(m, others);
        sqlite3_finalize(others);
        if (rc)
            return -1;
        others = prepare(m, "SELECT path,text FROM renamed WHERE path!='src/__init__.py' OR text IS NOT NULL");
        if (!others)
            return -1;
        while ((rc = sqlite3_step(others)) == SQLITE_ROW)
            if (overlay_file(s, TEXT(others, 0), prefix, strip, TEXT(others, 1), sqlite3_column_bytes(others, 1)))
                break;
        sqlite3_finalize(others);
        if (rc != SQLITE_DONE || sql(m, "DROP TABLE renamed"))
            return -1;
    }

    if (text) {
        if (overlay_file(s, path, prefix, strip, text, length))
            return -1;
    } else {
        sqlite3_bind_text(s->dirty, 1, path, -1, SQLITE_STATIC);
        if (finish(m, s->dirty) || sql(m, "DELETE FROM files WHERE path IN dirty AND path NOT IN seen"))
            return -1;
    }

    // Work from the deepest directory up: a remaining child (including a
    // namespace) keeps its parent alive. Never replace a real initializer.
    sqlite3_stmt *state = prepare(m, "SELECT (SELECT text IS NOT NULL FROM files WHERE path=?1),"
                                     "EXISTS(SELECT 1 FROM files WHERE path>=?2||'/' AND path<?2||'0' "
                                     "AND path!=?1)");
    if (!state)
        return -1;
    char *dir = strdup(path);
    int rc = 0;
    for (;;) {
        char *slash = strrchr(dir, '/');
        if (slash)
            *slash = 0;
        else if (old_root != root)
            strcpy(dir, "src");
        else
            break;
        char *init = join(dir, "__init__.py");
        sqlite3_bind_text(state, 1, init, -1, SQLITE_STATIC);
        sqlite3_bind_text(state, 2, dir, -1, SQLITE_STATIC);
        if (sqlite3_step(state) != SQLITE_ROW)
            rc = fail(m, "%s", sqlite3_errmsg(m->db));
        bool exists = sqlite3_column_type(state, 0) != SQLITE_NULL;
        bool real = sqlite3_column_int(state, 0);
        bool needed = sqlite3_column_int(state, 1) && !(strip && !strcmp(dir, "src"));
        sqlite3_reset(state);
        sqlite3_clear_bindings(state);
        if (!rc && !real && needed != exists) {
            if (needed)
                rc = overlay_file(s, init, prefix, strip, NULL, 0);
            else {
                sqlite3_bind_text(s->dirty, 1, init, -1, SQLITE_STATIC);
                rc = finish(m, s->dirty);
                if (!rc)
                    rc = sql(m, "DELETE FROM files WHERE path IN dirty AND path NOT IN seen");
            }
        }
        free(init);
        if (rc || !slash)
            break;
    }
    free(dir);
    sqlite3_finalize(state);
    return rc;
}

static int index_changes(CodeMap *m, IndexStats *stats, const char *path, const char *text, int length,
                         json_object **delta) {
    *stats = (IndexStats){0};
    m->error[0] = 0;
    if (sql(m, "BEGIN IMMEDIATE"))
        return -1;
    int rc = -1;
    Scan s = {.map = m, .stats = stats};
    if (sql(m,
            "CREATE TEMP TABLE seen(path TEXT PRIMARY KEY); CREATE TEMP TABLE dirty(path TEXT PRIMARY KEY);"
            "CREATE TEMP TABLE keep(path TEXT,scope TEXT,PRIMARY KEY(path,scope));"
            "CREATE TEMP TABLE changed(q TEXT PRIMARY KEY);"
            "CREATE TEMP TRIGGER dirty_file AFTER INSERT ON dirty BEGIN "
            "INSERT OR IGNORE INTO changed SELECT qualified FROM nodes WHERE path=new.path;"
            "DELETE FROM facts WHERE path=new.path; END;"))
        goto done;
    s.seen = prepare(m, "INSERT INTO seen VALUES(?)");
    s.same = prepare(m, "SELECT 1 FROM files WHERE path=? AND module=? AND text IS ?");
    s.save = prepare(m, "INSERT INTO files VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET "
                        "module=excluded.module,text=excluded.text");
    s.dirty = prepare(m, "INSERT OR IGNORE INTO dirty VALUES(?)");
    s.node = prepare(m, "INSERT INTO nodes(path,scope,name,qualified,parent_q,kind,line,col,end_line) "
                        "VALUES(?,?,?,?,?,?,?,?,?) "
                        "ON CONFLICT(path,scope) DO UPDATE SET "
                        "name=excluded.name,qualified=excluded.qualified,parent_q=excluded.parent_q,"
                        "kind=excluded.kind,line=excluded.line,col=excluded.col,end_line=excluded.end_line");
    s.fact = prepare(m, "INSERT INTO facts VALUES(?,?,?,?,?,?,?,?)");
    s.keep = prepare(m, "INSERT OR IGNORE INTO keep VALUES(?,?)");
    if (*m->error)
        goto done;
    if (path) {
        if (edit_overlay(&s, path, text, length))
            goto done;
    } else {
        char *init = join(m->root, "__init__.py");
        const char *prefix = access(init, F_OK) == 0 ? strrchr(m->root, '/') + 1 : "";
        free(init);
        if (walk(&s, "", prefix, "") ||
            sql(m, "INSERT INTO dirty SELECT path FROM files WHERE path NOT IN seen;"
                   "DELETE FROM files WHERE path NOT IN seen"))
            goto done;
        stats->removed = sqlite3_changes(m->db);
    }
    if (sql(m, "DROP TRIGGER dirty_file;"
               "DELETE FROM nodes WHERE path IN dirty AND (path,scope) NOT IN keep;"
               "INSERT OR IGNORE INTO changed SELECT qualified FROM nodes WHERE path IN dirty;"
               "INSERT OR IGNORE INTO dirty SELECT path FROM watches WHERE q IN changed;"
               "DELETE FROM watches WHERE path IN dirty;"
               "DELETE FROM edges WHERE source IN (SELECT id FROM nodes WHERE path IN dirty);"))
        goto done;
    if (resolve_dirty(m, stats))
        goto done;
    if (delta && !(*delta = file_map(m, true, path, !text)))
        goto done;
    if (sql(m, "DROP TABLE seen; DROP TABLE keep; DROP TABLE changed; DROP TABLE dirty; COMMIT"))
        goto done;
    rc = 0;
done:
    sqlite3_finalize(s.seen);
    sqlite3_finalize(s.same);
    sqlite3_finalize(s.save);
    sqlite3_finalize(s.dirty);
    sqlite3_finalize(s.node);
    sqlite3_finalize(s.fact);
    sqlite3_finalize(s.keep);
    if (rc)
        sqlite3_exec(m->db, "ROLLBACK", NULL, NULL, NULL);
    return rc;
}

int cm_index(CodeMap *m, IndexStats *stats) {
    return index_changes(m, stats, NULL, NULL, 0, NULL);
}

json_object *update_file(CodeMap *m, const char *path, const char *text, int length) {
    char *copy = strdup(path), *part, *rest = copy;
    bool valid = true;
    while ((part = strsep(&rest, "/"))) {
        size_t len = strlen(part);
        if (!len || skip_entry(part) || (!rest && (len <= 3 || strcmp(part + len - 3, ".py")))) {
            valid = false;
            break;
        }
    }
    free(copy);
    if (!valid) {
        fail(m, "Expected a workspace-relative Python file path");
        return NULL;
    }
    IndexStats stats;
    json_object *delta = NULL;
    if (index_changes(m, &stats, path, text, length, &delta)) {
        json_object_put(delta);
        return NULL;
    }
    return delta;
}
