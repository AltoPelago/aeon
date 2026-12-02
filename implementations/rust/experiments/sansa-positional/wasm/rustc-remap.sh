#!/bin/sh

aeon_positional_previous=
for argument; do
    if [ "$argument" = --target=wasm32-unknown-unknown ] ||
        { [ "$aeon_positional_previous" = --target ] && [ "$argument" = wasm32-unknown-unknown ]; }; then
        set -- "$@" "$AEON_POSITIONAL_SOURCE_REMAP" "$AEON_POSITIONAL_PHYSICAL_SOURCE_REMAP" \
            "$AEON_POSITIONAL_CACHE_REMAP" "$AEON_POSITIONAL_PHYSICAL_CACHE_REMAP"
        break
    fi
    aeon_positional_previous="$argument"
done

# Preserve Cargo's inherited jobserver file descriptors.
exec "$AEON_POSITIONAL_RUSTC" "$@"
