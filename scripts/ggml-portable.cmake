# Included before project() by scripts/build-worker.ps1 -Portable: ggml is built for AVX2 instead of the building CPU.
set(GGML_NATIVE OFF CACHE BOOL "Portable x86-64 AVX2 build" FORCE)
