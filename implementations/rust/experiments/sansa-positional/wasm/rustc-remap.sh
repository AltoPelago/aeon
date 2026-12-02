#!/bin/sh

if [ -n "${AEON_POSITIONAL_RUSTC_RECEIPT:-}" ]; then
    # Cargo passes a workspace wrapper ahead of rustc when one is configured.
    case "${2-}" in
        ''|-*) aeon_positional_compiler=$1 ;;
        *) aeon_positional_compiler=$2 ;;
    esac
    printf '%s\n' "$aeon_positional_compiler" > "$AEON_POSITIONAL_RUSTC_RECEIPT"
    exec "$@"
fi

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
