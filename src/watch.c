#include "internal.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <unistd.h>

// One short-lived observer per overlapping group of shell calls. The parent
// waits for ready before allowing execution and closes stdin to drain events.
static int fd;
static char **dirs;
static size_t capacity;

static void emit(const char *action, const char *path) {
    json_object *name = json_object_new_string(path);
    printf("[\"%s\",%s]\n", action, json_object_to_json_string_ext(name, JSON_C_TO_STRING_PLAIN));
    json_object_put(name);
}

static char *child(const char *dir, const char *name) {
    char *path;
    if (asprintf(&path, "%s%s%s", dir, *dir ? "/" : "", name) < 0) abort();
    return path;
}

static void observe(const char *dir, bool added) {
    const char *path = *dir ? dir : ".";
    int wd = inotify_add_watch(fd, path, IN_ONLYDIR | IN_DONT_FOLLOW | IN_ACCESS | IN_CLOSE_WRITE |
                              IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO | IN_EXCL_UNLINK);
    if (wd < 0) {
        if (errno != ENOENT) perror("Codemap watch");
        return;
    }
    if ((size_t)wd >= capacity) {
        size_t next = 2 * (size_t)wd + 16;
        dirs = reallocarray(dirs, next, sizeof(*dirs));
        if (!dirs) abort();
        memset(dirs + capacity, 0, (next - capacity) * sizeof(*dirs));
        capacity = next;
    }
    free(dirs[wd]);
    dirs[wd] = strdup(dir);
    DIR *stream = opendir(path);
    if (!stream) return;
    struct dirent *entry;
    while ((entry = readdir(stream))) {
        if (skip_entry(entry->d_name)) continue;
        unsigned type = entry->d_type;
        if (type == DT_UNKNOWN) {
            struct stat st;
            if (fstatat(dirfd(stream), entry->d_name, &st, AT_SYMLINK_NOFOLLOW)) continue;
            type = IFTODT(st.st_mode);
        }
        if (type != DT_DIR && !(added && type == DT_REG)) continue;
        char *sub = child(dir, entry->d_name);
        if (type == DT_DIR) observe(sub, added);
        else emit("create", sub); // created before its parent watch was installed
        free(sub);
    }
    closedir(stream);
}

static void report(const struct inotify_event *event) {
    if (event->mask & IN_Q_OVERFLOW) {
        fputs("Codemap watch: event queue overflow\n", stderr);
        return;
    }
    if (!event->len || skip_entry(event->name)) return;
    char *path = child(dirs[event->wd], event->name);
    if (event->mask & IN_ISDIR) {
        if (event->mask & (IN_CREATE | IN_MOVED_TO)) observe(path, true);
    } else if (event->mask & (IN_DELETE | IN_MOVED_FROM)) emit("delete", path);
    else if (event->mask & IN_CREATE) emit("create", path);
    else if (event->mask & (IN_CLOSE_WRITE | IN_MOVED_TO)) emit("write", path);
    else if (event->mask & IN_ACCESS) emit("access", path);
    free(path);
}

int watch_project(const char *root) {
    if (chdir(root) || (fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC)) < 0) {
        perror("Codemap watch");
        return 1;
    }
    observe("", false);
    if (!capacity) return 1;
    puts("[\"ready\"]");
    fflush(stdout);
    struct pollfd sources[] = {{fd, POLLIN, 0}, {STDIN_FILENO, POLLIN, 0}};
    for (;;) {
        if (poll(sources, 2, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        _Alignas(struct inotify_event) char buffer[65536];
        ssize_t size;
        while ((size = read(fd, buffer, sizeof buffer)) > 0) {
            for (ssize_t pos = 0; pos < size;) {
                struct inotify_event *event = (void *)(buffer + pos);
                report(event);
                pos += sizeof(*event) + event->len;
            }
        }
        fflush(stdout);
        if (sources[1].revents || (size < 0 && errno != EAGAIN && errno != EINTR)) break;
    }
    close(fd);
    for (size_t i = 0; i < capacity; i++) free(dirs[i]);
    free(dirs);
    return 0;
}
