#ifndef CODEMAP_PYTHON_H
#define CODEMAP_PYTHON_H

#include <stddef.h>

/* Callback strings are borrowed for the duration of each call. Positions are
 * one-based, with byte columns and inclusive end lines. A nonzero callback
 * result stops traversal and is returned unchanged; parser errors return -1. */
int python_parse(const char *text, size_t length, void *ctx,
                 int (*symbol)(void *, const char *scope, const char *name, const char *kind, int line,
                               int col, int end_line),
                 int (*fact)(void *, const char *scope, const char *kind, const char *name, const char *value,
                             int line, int col, int end_line));

#endif
