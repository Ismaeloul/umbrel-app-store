#!/bin/sh
# Arranca como root solo para asegurar que /data es de 1000:1000 (si Docker crea la carpeta
# al montarla, nace de root) y baja a 1000:1000 antes de lanzar la app. La app nunca corre
# como root.
set -eu

if [ "$(id -u)" = "0" ]; then
    chown 1000:1000 /data
    exec setpriv --reuid=1000 --regid=1000 --clear-groups "$@"
fi
exec "$@"
