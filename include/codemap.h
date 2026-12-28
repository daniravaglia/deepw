#pragma once
#include <json-c/json.h>

typedef struct CodeMap CodeMap;
typedef struct {
    int files, parsed, removed, resolved;
} IndexStats;
// Pass NULL for the default per-workspace cache, or ":memory:" for no disk cache.
CodeMap *cm_open(const char *root, const char *database);
int cm_index(CodeMap *map, IndexStats *stats);
const char *cm_error(CodeMap *map);
// Returns an owned JSON value, or NULL on invalid parameters or query failure.
json_object *cm_query(CodeMap *map, const char *method, json_object *params);
void cm_close(CodeMap *map);
