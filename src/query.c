#include "internal.h"

#define NODE_COLUMNS                                                                                         \
    "SELECT n.id,n.name,n.qualified,n.kind,n.path,n.line,n.col,n.end_line,"                                  \
    "(SELECT p.id FROM nodes p WHERE p.qualified=n.parent_q ORDER BY p.path LIMIT 1) AS parent FROM nodes "  \
    "n "
#define EDGE_COLUMNS                                                                                         \
    "SELECT e.source,e.target,e.kind,e.name,n.path,e.line,e.col,e.end_line,n.qualified AS "                  \
    "caller,t.qualified AS destination "                                                                     \
    "FROM edges e JOIN nodes n ON n.id=e.source LEFT JOIN nodes t ON e.target=t.id "

static json_object *collect(CodeMap *m, sqlite3_stmt *s, bool single) {
    json_object *out = single ? NULL : json_object_new_array();
    int rc;
    while ((rc = sqlite3_step(s)) == SQLITE_ROW) {
        json_object *row = json_object_new_object();
        for (int i = 0; i < sqlite3_column_count(s); i++) {
            json_object *v = NULL;
            int type = sqlite3_column_type(s, i);
            if (type == SQLITE_INTEGER)
                v = json_object_new_int64(sqlite3_column_int64(s, i));
            else if (type == SQLITE_TEXT)
                v = json_object_new_string_len(TEXT(s, i), sqlite3_column_bytes(s, i));
            json_object_object_add(row, sqlite3_column_name(s, i), v);
        }
        if (single) {
            out = row;
            break;
        }
        json_object_array_add(out, row);
    }
    if (rc != SQLITE_DONE && rc != SQLITE_ROW) {
        fail(m, "%s", sqlite3_errmsg(m->db));
        json_object_put(out);
        out = NULL;
    } else if (!out)
        fail(m, "Unknown symbol or no source file for this namespace");
    sqlite3_reset(s);
    return out;
}

static json_object *rows(CodeMap *m, const char *query, int64_t id, const char *search, bool single) {
    sqlite3_stmt *s = prepare(m, query);
    if (!s)
        return NULL;
    if (search)
        sqlite3_bind_text(s, 1, search, -1, SQLITE_STATIC);
    else if (id)
        sqlite3_bind_int64(s, 1, id);
    json_object *out = collect(m, s, single);
    sqlite3_finalize(s);
    return out;
}

// During an edit dirty includes both rewritten paths and consumers whose watches fired.
json_object *file_map(CodeMap *m, bool stream, const char *changed, bool removed) {
    const char *query = changed
        ? "SELECT path,CASE WHEN path=?1 THEN text END FROM files "
          "WHERE (path IN dirty OR path=?1) AND text IS NOT NULL ORDER BY path"
        : stream ? "SELECT path,text FROM files WHERE text IS NOT NULL ORDER BY path"
                 : "SELECT path,id FROM files JOIN nodes USING(path) "
                   "WHERE scope='' AND text IS NOT NULL ORDER BY path";
    sqlite3_stmt *files = prepare(m, query);
    sqlite3_stmt *symbols = prepare(m, "SELECT name,qualified,kind,line,end_line FROM nodes "
                                      "WHERE path=? AND scope!='' ORDER BY line,col");
    sqlite3_stmt *edges = prepare(m, "SELECT t.path AS target,e.kind,e.line,n.qualified AS 'from',"
                                    "COALESCE(t.qualified,e.name) AS 'to',e.name AS unresolved,"
                                    "CASE WHEN f.path IS NOT NULL THEN 1 ELSE 0 END AS resolved "
                                    "FROM nodes n JOIN edges e ON e.source=n.id LEFT JOIN nodes t ON e.target=t.id "
                                    "LEFT JOIN files f ON f.path=t.path AND f.text IS NOT NULL "
                                    "WHERE n.path=? AND (t.id IS NULL OR f.path IS NOT NULL) ORDER BY e.line,e.col");
    json_object *out = NULL, *items = json_object_new_array();
    if (!files || !symbols || !edges)
        goto done;
    if (changed)
        sqlite3_bind_text(files, 1, changed, -1, SQLITE_STATIC);
    int rc;
    while ((rc = sqlite3_step(files)) == SQLITE_ROW) {
        json_object *item = json_object_new_object();
        json_object_array_add(items, item);
        json_object_object_add(item, "path", json_object_new_string(TEXT(files, 0)));
        if (!stream)
            json_object_object_add(item, "id", json_object_new_int64(sqlite3_column_int64(files, 1)));
        else if (sqlite3_column_type(files, 1) != SQLITE_NULL)
            json_object_object_add(item, "text",
                                   json_object_new_string_len(TEXT(files, 1), sqlite3_column_bytes(files, 1)));
        sqlite3_bind_value(symbols, 1, sqlite3_column_value(files, 0));
        sqlite3_bind_value(edges, 1, sqlite3_column_value(files, 0));
        json_object_object_add(item, "symbols", collect(m, symbols, false));
        json_object_object_add(item, "edges", collect(m, edges, false));
        if (*m->error)
            goto done;
    }
    if (rc != SQLITE_DONE) {
        fail(m, "%s", sqlite3_errmsg(m->db));
        goto done;
    }
    out = json_object_new_object();
    json_object *deleted = json_object_new_array();
    if (removed)
        json_object_array_add(deleted, json_object_new_string(changed));
    json_object_object_add(out, "removed", deleted);
    json_object_object_add(out, "files", items);
    if (!stream) json_object_object_add(out, "root", json_object_new_string(m->root));
done:
    if (!out)
        json_object_put(items);
    sqlite3_finalize(files);
    sqlite3_finalize(symbols);
    sqlite3_finalize(edges);
    return out;
}

json_object *cm_query(CodeMap *m, const char *method, json_object *params) {
    m->error[0] = 0;
    if (!strcmp(method, "map"))
        return file_map(m, false, NULL, false);
    if (!strcmp(method, "graph")) {
        if (sql(m, "BEGIN"))
            return NULL;
        json_object *nodes = rows(m, NODE_COLUMNS "ORDER BY n.qualified,n.path", 0, NULL, false);
        json_object *edges =
            nodes ? rows(m, EDGE_COLUMNS "ORDER BY e.source,e.line,e.col", 0, NULL, false) : NULL;
        if (sql(m, "COMMIT") || !nodes || !edges) {
            json_object_put(nodes);
            json_object_put(edges);
            return NULL;
        }
        json_object *result = json_object_new_object();
        json_object_object_add(result, "root", json_object_new_string(m->root));
        json_object_object_add(result, "nodes", nodes);
        json_object_object_add(result, "edges", edges);
        return result;
    }
    if (!strcmp(method, "find")) {
        json_object *q = json_object_object_get(params, "query");
        if (!json_object_is_type(q, json_type_string)) {
            fail(m, "Expected query string");
            return NULL;
        }
        return rows(m, NODE_COLUMNS "WHERE instr(lower(n.qualified),lower(?))>0 ORDER BY n.qualified", 0,
                    json_object_get_string(q), false);
    }
    json_object *key = json_object_object_get(params, "id");
    int64_t id = json_object_get_int64(key);
    if (!json_object_is_type(key, json_type_int) || id < 1) {
        fail(m, "Expected positive symbol id");
        return NULL;
    }
    if (!strcmp(method, "source"))
        return rows(m,
                    "SELECT f.text FROM nodes n JOIN files f USING(path) WHERE n.id=? AND f.text IS NOT NULL",
                    id, NULL, true);
    if (!strcmp(method, "show"))
        return rows(m, NODE_COLUMNS "WHERE n.id=?", id, NULL, true);
    if (!strcmp(method, "callers"))
        return rows(
            m, EDGE_COLUMNS "WHERE e.target=? AND e.kind IN ('calls','instantiates') ORDER BY n.path,e.line",
            id, NULL, false);
    if (!strcmp(method, "references"))
        return rows(m, EDGE_COLUMNS "WHERE e.target=? ORDER BY n.path,e.line", id, NULL, false);
    if (!strcmp(method, "deps"))
        return rows(m, EDGE_COLUMNS "WHERE e.source=? ORDER BY e.line,e.col", id, NULL, false);
    fail(m, "Unknown query method");
    return NULL;
}
