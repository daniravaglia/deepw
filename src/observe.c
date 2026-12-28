// Watch a project for the lifetime of a Claude Bash call. stdin EOF is the
// completion barrier: drain queued events before closing the output pipe.
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <unistd.h>

static int events;
static char **dirs;
static size_t capacity;
static int warned;

static int skip(const char *name) {
    return name[0] == '.' || !strcmp(name, "node_modules") || !strcmp(name, "__pycache__") ||
           !strcmp(name, "venv") || !strcmp(name, "build") || !strcmp(name, "dist") ||
           !strcmp(name, "site-packages") || !strcmp(name, "target");
}

static void emit(char kind, const char *path) {
    // NUL framing also handles tabs, quotes and newlines in filenames.
    printf("%c%s%c", kind, path, 0);
}

static void watch_dir(const char *path, int created) {
    int wd = inotify_add_watch(events, *path ? path : ".", IN_ONLYDIR | IN_DONT_FOLLOW |
        IN_ACCESS | IN_CREATE | IN_MODIFY | IN_MOVED_TO | IN_MOVED_FROM | IN_DELETE);
    if (wd < 0) {
        if (!warned && errno != ENOENT) {
            perror("Codemap: incomplete Bash coverage");
            warned = 1;
        }
        return;
    }
    if ((size_t)wd >= capacity) {
        size_t next = (size_t)wd * 2 + 16;
        char **expanded = reallocarray(dirs, next, sizeof(*dirs));
        if (!expanded) exit(1);
        dirs = expanded;
        memset(dirs + capacity, 0, (next - capacity) * sizeof(*dirs));
        capacity = next;
    }
    free(dirs[wd]);
    dirs[wd] = strdup(path);
    if (!dirs[wd]) exit(1);
    DIR *dir = opendir(*path ? path : ".");
    if (!dir) return;
    struct dirent *entry;
    while ((entry = readdir(dir))) {
        if (skip(entry->d_name)) continue;
        unsigned char type = entry->d_type;
        if (type == DT_UNKNOWN) {
            struct stat st;
            if (fstatat(dirfd(dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW)) continue;
            type = IFTODT(st.st_mode);
        }
        if (type != DT_DIR && !(created && type == DT_REG)) continue;
        char *child;
        if (asprintf(&child, "%s%s%s", path, *path ? "/" : "", entry->d_name) < 0) exit(1);
        if (type == DT_DIR) watch_dir(child, created);
        else emit('C', child);
        free(child);
    }
    closedir(dir);
}

static void handle(const struct inotify_event *e) {
    if (e->mask & IN_Q_OVERFLOW) fprintf(stderr, "Codemap: Bash event queue overflow\n");
    if (!e->len || skip(e->name) || e->wd < 0 || (size_t)e->wd >= capacity || !dirs[e->wd]) return;
    const char *base = dirs[e->wd];
    char *path;
    if (asprintf(&path, "%s%s%s", base, *base ? "/" : "", e->name) < 0) exit(1);
    if (e->mask & IN_ISDIR) {
        // A fast command may already have populated the new directory.
        if (e->mask & (IN_CREATE | IN_MOVED_TO)) watch_dir(path, 1);
    } else {
        emit(e->mask & IN_ACCESS ? 'R' : e->mask & IN_CREATE ? 'C' :
             e->mask & (IN_DELETE | IN_MOVED_FROM) ? 'D' : 'W', path);
    }
    free(path);
}

int main(void) {
    events = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (events < 0) { perror("Codemap: inotify"); return 1; }
    watch_dir("", 0);
    emit('S', "");
    fflush(stdout);
    struct pollfd fds[] = {{events, POLLIN, 0}, {STDIN_FILENO, POLLIN, 0}};
    for (;;) {
        int timeout = fds[1].fd < 0 ? 100 : -1;
        int ready = poll(fds, 2, timeout);
        if (ready < 0) {
            if (errno == EINTR) continue;
            return 1;
        }
        if (!ready && fds[1].fd < 0) break;
        _Alignas(struct inotify_event) char buf[65536];
        ssize_t n;
        while ((n = read(events, buf, sizeof(buf))) > 0) {
            for (ssize_t i = 0; i < n;) {
                const struct inotify_event *e = (const void *)(buf + i);
                handle(e);
                i += sizeof(*e) + e->len;
            }
        }
        fflush(stdout);
        if (fds[1].revents) fds[1].fd = -1;
    }
    for (size_t i = 0; i < capacity; i++) free(dirs[i]);
    free(dirs);
    close(events);
    return 0;
}
