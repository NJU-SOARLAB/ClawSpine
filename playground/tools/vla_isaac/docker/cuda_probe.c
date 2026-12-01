/* Minimal CUDA Driver API probe: no CUDA toolkit and no model dependencies.
 * Compile on the matching Ubuntu host, execute only inside the GPU container.
 */
#include <dlfcn.h>
#include <stdio.h>
#include <stdint.h>

typedef int CUresult;
typedef int CUdevice;
typedef void *CUcontext;
typedef unsigned long long CUdeviceptr;

#define LOAD(name, signature) \
    signature = dlsym(library, #name); \
    if (!(name)) { fprintf(stderr, "Missing CUDA symbol: %s\n", #name); return 2; }
#define CHECK(call) do { int status = (call); if (status != 0) { \
    fprintf(stderr, "%s failed with CUDA status %d\n", #call, status); return 3; } } while (0)

int main(void) {
    void *library = dlopen("libcuda.so.1", RTLD_NOW | RTLD_LOCAL);
    if (!library) { fprintf(stderr, "CUDA driver library unavailable: %s\n", dlerror()); return 1; }
    LOAD(cuInit, CUresult (*cuInit)(unsigned int));
    LOAD(cuDeviceGet, CUresult (*cuDeviceGet)(CUdevice *, int));
    LOAD(cuDeviceGetName, CUresult (*cuDeviceGetName)(char *, int, CUdevice));
    LOAD(cuCtxCreate_v2, CUresult (*cuCtxCreate_v2)(CUcontext *, unsigned int, CUdevice));
    LOAD(cuMemAlloc_v2, CUresult (*cuMemAlloc_v2)(CUdeviceptr *, size_t));
    LOAD(cuMemsetD8_v2, CUresult (*cuMemsetD8_v2)(CUdeviceptr, unsigned char, size_t));
    LOAD(cuMemcpyDtoH_v2, CUresult (*cuMemcpyDtoH_v2)(void *, CUdeviceptr, size_t));
    LOAD(cuMemFree_v2, CUresult (*cuMemFree_v2)(CUdeviceptr));
    LOAD(cuCtxDestroy_v2, CUresult (*cuCtxDestroy_v2)(CUcontext));
    CUdevice device; CUcontext context; CUdeviceptr allocation; char name[256];
    unsigned char observed[256];
    CHECK(cuInit(0)); CHECK(cuDeviceGet(&device, 0));
    CHECK(cuDeviceGetName(name, sizeof(name), device));
    CHECK(cuCtxCreate_v2(&context, 0, device));
    CHECK(cuMemAlloc_v2(&allocation, sizeof(observed)));
    CHECK(cuMemsetD8_v2(allocation, 0x5a, sizeof(observed)));
    CHECK(cuMemcpyDtoH_v2(observed, allocation, sizeof(observed)));
    int ok = 1;
    for (size_t index = 0; index < sizeof(observed); index++) if (observed[index] != 0x5a) ok = 0;
    CHECK(cuMemFree_v2(allocation)); CHECK(cuCtxDestroy_v2(context));
    dlclose(library);
    printf("CUDA context/allocation/memset/device-to-host: %s; device=%s\n", ok ? "PASS" : "FAIL", name);
    return ok ? 0 : 4;
}
