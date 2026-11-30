#!/bin/sh
set -eu

files_dir=${CLOUD_FILES_DIR:-/files}
data_dir=${CLOUD_DATA_DIR:-/data}
mkdir -p -- "$files_dir" "$data_dir"

if [ "$(id -u)" = 0 ]; then
    for directory in "$files_dir" "$data_dir"; do
        owner=$(stat -Lc '%u:%g' -- "$directory")
        if [ "$owner" != 1000:1000 ]; then
            chown 1000:1000 -- "$directory"
        fi
    done
    exec setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs -- "$@"
fi

exec "$@"
