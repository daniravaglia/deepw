#pragma once
#include "codemap.h"
#include <sqlite3.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct CodeMap {
    sqlite3 *db;
    char *root;
    char error[512];
};
#define TEXT(stmt, i) ((const char *)sqlite3_column_text((stmt), (i)))
int fail(CodeMap *map, const char *format, ...) __attribute__((format(printf, 2, 3)));
int sql(CodeMap *map, const char *query);
sqlite3_stmt *prepare(CodeMap *map, const char *query);
int finish(CodeMap *map, sqlite3_stmt *stmt);
char *dotted(const char *scope, const char *name);
int resolve_dirty(CodeMap *map, IndexStats *stats);
bool skip_entry(const char *name);
int watch_project(const char *root);
json_object *file_map(CodeMap *map, bool stream, const char *changed, bool removed);
json_object *update_file(CodeMap *map, const char *path, const char *text, int length);
