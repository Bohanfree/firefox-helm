#!/bin/sh
unset NODE_OPTIONS NODE_PATH
exec '@@NODE_EXE@@' "${0%/*}/main.mjs"
