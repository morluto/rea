#define PSAPI_VERSION 2
#include "process_identity.hpp"

#include <psapi.h>
#include <tlhelp32.h>

#include <cmath>
#include <cstddef>
#include <iomanip>
#include <limits>
#include <sstream>
#include <utility>

namespace rea {

namespace {

using namespace process_identity;

constexpr size_t MAX_SINGLE_SAMPLE_BYTES = 16ULL * 1024 * 1024;

typedef HRESULT(WINAPI* PFN_GetThreadDescription)(HANDLE, PWSTR*);

struct SampleRequest {
  DWORD pid = 0;
  std::wstring executable;
  std::string sha256;
  std::optional<double> launchTime;
  std::optional<std::wstring> mappedNtPath;
  bool includeThreads = true;
  bool includeModules = true;
  uint32_t maxThreads = 256;
  uint32_t maxModules = 512;
  uint64_t timeoutMs = 30000ULL;
};

struct MemoryCounters {
  uint64_t privateUsageBytes = 0;
  uint64_t workingSetBytes = 0;
  uint64_t peakWorkingSetBytes = 0;
  uint64_t pagefileUsageBytes = 0;
  uint32_t pageFaultCount = 0;
};

struct CpuTimes {
  double kernelTimeMs = 0;
  double userTimeMs = 0;
};

struct ThreadSample {
  uint32_t tid = 0;
  std::optional<double> creationTime;
  std::optional<double> kernelTimeMs;
  std::optional<double> userTimeMs;
  std::optional<std::wstring> name;
};

struct ModuleSample {
  std::optional<std::wstring> path;
  std::string baseAddress;
  std::optional<uint64_t> sizeBytes;
};

struct SampleSnapshot {
  DWORD pid = 0;
  std::wstring executable;
  double launchTime = 0;
  std::wstring mappedNtPath;
  std::wstring windowsDirectory;
  std::optional<MemoryCounters> memory;
  std::optional<CpuTimes> cpu;
  std::optional<uint32_t> handleCount;
  std::optional<uint32_t> gdiObjectCount;
  std::optional<uint32_t> userObjectCount;
  std::optional<uint32_t> totalThreads;
  bool threadsTruncated = false;
  std::vector<ThreadSample> threads;
  std::optional<uint32_t> totalModules;
  bool modulesTruncated = false;
  bool modulesAvailable = false;
  std::vector<ModuleSample> modules;
  bool processExited = false;
  bool truncated = false;
  std::vector<std::string> gaps;
};

struct SampleOutcome {
  bool ok = false;
  std::optional<SampleSnapshot> snapshot;
  std::optional<BoundaryFailure> boundary;
};

SampleOutcome sampleBoundaryError(std::string code, std::string message) {
  SampleOutcome out;
  out.ok = false;
  out.boundary = BoundaryFailure{std::move(code), std::move(message)};
  return out;
}

double filetimeToMs(const FILETIME& ft) noexcept {
  const uint64_t ticks =
      (static_cast<uint64_t>(ft.dwHighDateTime) << 32) |
      static_cast<uint64_t>(ft.dwLowDateTime);
  return static_cast<double>(ticks) / 10000.0;
}

std::optional<double> filetimeToUnixSeconds(const FILETIME& ft) noexcept {
  const uint64_t ticks =
      (static_cast<uint64_t>(ft.dwHighDateTime) << 32) |
      static_cast<uint64_t>(ft.dwLowDateTime);
  if (ticks < WINDOWS_TO_UNIX_EPOCH_TICKS) return std::nullopt;
  return static_cast<double>(ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10000000.0;
}

std::string formatHexAddress(uintptr_t address) {
  std::ostringstream out;
  out << "0x" << std::hex << std::nouppercase << address;
  return out.str();
}

using ModulePathMap = std::vector<std::pair<std::wstring, std::wstring>>;

ModulePathMap queryModulePathMap(const SampleSnapshot& snapshot) {
  ModulePathMap paths;
  const auto addDirectory = [&paths](std::wstring display) {
    Handle directory(CreateFileW(
        display.c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
    if (!directory.valid()) return;
    auto actual = queryObjectNtPath(directory.get());
    if (!actual.has_value()) return;
    while (!display.empty() && (display.back() == L'\\' || display.back() == L'/'))
      display.pop_back();
    while (!actual->empty() && actual->back() == L'\\') actual->pop_back();
    if (!display.empty() && !actual->empty())
      paths.emplace_back(std::move(display), std::move(*actual));
  };
  // Preserve the roots used by classification before choosing a drive alias.
  // Query the parent itself: a symlinked executable may live elsewhere.
  addDirectory(snapshot.windowsDirectory);
  const auto separator = snapshot.executable.find_last_of(L"\\/");
  if (separator != std::wstring::npos)
    addDirectory(snapshot.executable.substr(0, separator + 1));
  std::wstring device(32768, L'\0');
  for (wchar_t letter = L'A'; letter <= L'Z'; ++letter) {
    const wchar_t drive[] = {letter, L':', L'\0'};
    if (QueryDosDeviceW(drive, device.data(),
                        static_cast<DWORD>(device.size())) == 0) continue;
    paths.emplace_back(drive, device.c_str());
  }
  return paths;
}

std::optional<std::wstring> mappedModulePath(HANDLE process, HMODULE module,
                                           const ModulePathMap& paths) {
  const auto mapped = queryMappedImageNtPath(process, module);
  if (!mapped.value.has_value()) return std::nullopt;
  // Resolve the section's device coordinate without opening or redirecting the file.
  for (const auto& [display, device] : paths) {
    const size_t length = device.size();
    if (mapped.value->size() > length && (*mapped.value)[length] == L'\\' &&
        CompareStringOrdinal(mapped.value->data(), static_cast<int>(length),
                             device.data(), static_cast<int>(length), TRUE) == CSTR_EQUAL) {
      return display + mapped.value->substr(length);
    }
  }
  return std::nullopt;
}

std::wstring queryWindowsDirectory() {
  std::wstring buf(MAX_PATH + 1, L'\0');
  UINT len = GetWindowsDirectoryW(buf.data(), static_cast<UINT>(buf.size()));
  if (len > buf.size()) {
    buf.resize(len + 1);
    len = GetWindowsDirectoryW(buf.data(), static_cast<UINT>(buf.size()));
  }
  if (len == 0 || len >= buf.size()) return L"";
  buf.resize(len);
  return buf;
}

PFN_GetThreadDescription resolveGetThreadDescription() noexcept {
  HMODULE kernel32 = GetModuleHandleW(L"kernel32.dll");
  if (kernel32 == nullptr) return nullptr;
  return reinterpret_cast<PFN_GetThreadDescription>(
      reinterpret_cast<void*>(GetProcAddress(kernel32, "GetThreadDescription")));
}

std::optional<std::wstring> queryThreadName(HANDLE thread,
                                            PFN_GetThreadDescription fn) {
  if (fn == nullptr) return std::nullopt;
  PWSTR raw = nullptr;
  const HRESULT hr = fn(thread, &raw);
  if (FAILED(hr) || raw == nullptr) return std::nullopt;
  struct LocalFreeGuard {
    PWSTR ptr;
    ~LocalFreeGuard() {
      if (ptr != nullptr) LocalFree(ptr);
    }
  } guard{raw};
  std::wstring name(raw);
  if (name.empty()) return std::nullopt;
  return name;
}

SampleOutcome executeSampleSnapshot(const SampleRequest& req) {
  const TimePoint deadline =
      SteadyClock::now() + std::chrono::milliseconds(req.timeoutMs);

  // 1. Open process read-only; degrade gracefully if only PROCESS_VM_READ is denied.
  bool hasVmRead = false;
  Handle process;
  std::vector<std::string> openingGaps;
  if (req.includeModules) {
    process.reset(OpenProcess(
        PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | SYNCHRONIZE, FALSE,
        req.pid));
    if (process.valid()) {
      hasVmRead = true;
    } else if (GetLastError() == ERROR_ACCESS_DENIED) {
      process.reset(OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE, FALSE,
                                req.pid));
      if (process.valid()) {
        openingGaps.push_back(
            "Module enumeration denied (PROCESS_VM_READ unavailable); memory, CPU, thread, handle, and GUI counters remain available");
      }
    }
  } else {
    process.reset(
        OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE, FALSE, req.pid));
  }

  if (!process.valid()) {
    const DWORD err = GetLastError();
    if (err == ERROR_ACCESS_DENIED) {
      return sampleBoundaryError(
          "process-access-denied",
          "Access denied while inspecting the selected PID; elevated or protected processes cannot be sampled without matching privileges");
    }
    return sampleBoundaryError(
        "pid-not-application",
        "No accessible running process matches the selected PID");
  }

  // 2. Verify process liveness, creation time, and live MEM_IMAGE backing file.
  VerifiedProcessImage verified;
  if (auto idErr = verifyTargetExecutableIdentity(
          process.get(), req.executable, req.sha256, req.launchTime,
          req.mappedNtPath, deadline, verified)) {
    return sampleBoundaryError(std::move(idErr->code), std::move(idErr->message));
  }

  SampleSnapshot snap;
  snap.pid = req.pid;
  snap.executable = req.executable;
  snap.launchTime = verified.launchTime;
  snap.mappedNtPath = std::move(verified.mappedNtPath);
  snap.windowsDirectory = queryWindowsDirectory();
  for (auto& g : openingGaps) {
    snap.gaps.push_back(std::move(g));
    snap.truncated = true;
  }

  size_t estimatedBytes = 512 + snap.executable.size() * 6 +
                          snap.mappedNtPath.size() * 6 +
                          snap.windowsDirectory.size() * 6;

  // 3. Process memory counters (GetProcessMemoryInfo / K32GetProcessMemoryInfo).
  PROCESS_MEMORY_COUNTERS_EX mem{};
  mem.cb = sizeof(mem);
  if (K32GetProcessMemoryInfo(
          process.get(), reinterpret_cast<PPROCESS_MEMORY_COUNTERS>(&mem),
          sizeof(mem))) {
    snap.memory = MemoryCounters{
        static_cast<uint64_t>(mem.PrivateUsage),
        static_cast<uint64_t>(mem.WorkingSetSize),
        static_cast<uint64_t>(mem.PeakWorkingSetSize),
        static_cast<uint64_t>(mem.PagefileUsage),
        static_cast<uint32_t>(mem.PageFaultCount),
    };
  } else {
    snap.gaps.push_back("GetProcessMemoryInfo failed (Win32 " +
                        std::to_string(GetLastError()) + ")");
    snap.truncated = true;
  }

  // 4. Process CPU times (GetProcessTimes) + PID-reuse guard.
  FILETIME creation{}, exitTime{}, kernel{}, user{};
  if (GetProcessTimes(process.get(), &creation, &exitTime, &kernel, &user)) {
    const auto observedLaunch = filetimeToUnixSeconds(creation);
    if (!observedLaunch.has_value() || *observedLaunch != snap.launchTime) {
      return sampleBoundaryError("process-replaced",
                                 "Selected process was replaced during sampling");
    }
    snap.cpu = CpuTimes{filetimeToMs(kernel), filetimeToMs(user)};
  } else {
    snap.gaps.push_back("GetProcessTimes failed (Win32 " +
                        std::to_string(GetLastError()) + ")");
    snap.truncated = true;
  }

  // 5. Handle count and GDI/USER GUI resource counts.
  DWORD handleCount = 0;
  if (GetProcessHandleCount(process.get(), &handleCount)) {
    snap.handleCount = static_cast<uint32_t>(handleCount);
  } else {
    snap.gaps.push_back("GetProcessHandleCount failed (Win32 " +
                        std::to_string(GetLastError()) + ")");
    snap.truncated = true;
  }

  SetLastError(ERROR_SUCCESS);
  const DWORD gdiCount = GetGuiResources(process.get(), GR_GDIOBJECTS);
  const DWORD gdiErr = GetLastError();
  if (gdiCount != 0 || gdiErr == ERROR_SUCCESS) {
    snap.gdiObjectCount = static_cast<uint32_t>(gdiCount);
  } else {
    snap.gaps.push_back("GetGuiResources(GR_GDIOBJECTS) failed (Win32 " +
                        std::to_string(gdiErr) + ")");
    snap.truncated = true;
  }

  SetLastError(ERROR_SUCCESS);
  const DWORD userCount = GetGuiResources(process.get(), GR_USEROBJECTS);
  const DWORD userErr = GetLastError();
  if (userCount != 0 || userErr == ERROR_SUCCESS) {
    snap.userObjectCount = static_cast<uint32_t>(userCount);
  } else {
    snap.gaps.push_back("GetGuiResources(GR_USEROBJECTS) failed (Win32 " +
                        std::to_string(userErr) + ")");
    snap.truncated = true;
  }

  // 6. Thread snapshot (CreateToolhelp32Snapshot + GetThreadTimes + GetThreadDescription).
  if (req.includeThreads) {
    if (isTimedOut(deadline)) {
      return sampleBoundaryError(
          "timeout", "Process sample reached its deadline before thread enumeration");
    }
    Handle threadSnap(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0));
    if (!threadSnap.valid()) {
      snap.gaps.push_back("CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD) failed (Win32 " +
                          std::to_string(GetLastError()) + ")");
      snap.truncated = true;
    } else {
      const PFN_GetThreadDescription getThreadDesc = resolveGetThreadDescription();
      THREADENTRY32 te{};
      te.dwSize = sizeof(te);
      uint32_t totalThreads = 0;
      uint32_t unreadableThreads = 0;
      bool walkComplete = false;
      bool budgetStopped = false;
      SetLastError(ERROR_SUCCESS);
      if (Thread32First(threadSnap.get(), &te)) {
        while (true) {
          if (te.dwSize >= offsetof(THREADENTRY32, th32OwnerProcessID) +
                               sizeof(te.th32OwnerProcessID) &&
              te.th32OwnerProcessID == req.pid) {
            ++totalThreads;
            if (snap.threads.size() < req.maxThreads) {
              ThreadSample entry;
              entry.tid = static_cast<uint32_t>(te.th32ThreadID);
              Handle th(OpenThread(THREAD_QUERY_LIMITED_INFORMATION, FALSE,
                                   te.th32ThreadID));
              if (th.valid() && GetProcessIdOfThread(th.get()) == req.pid) {
                FILETIME tCreate{}, tExit{}, tKernel{}, tUser{};
                if (GetThreadTimes(th.get(), &tCreate, &tExit, &tKernel, &tUser)) {
                  entry.creationTime = filetimeToUnixSeconds(tCreate);
                  entry.kernelTimeMs = filetimeToMs(tKernel);
                  entry.userTimeMs = filetimeToMs(tUser);
                } else {
                  ++unreadableThreads;
                }
                entry.name = queryThreadName(th.get(), getThreadDesc);
              } else {
                ++unreadableThreads;
              }
              estimatedBytes += 96 + (entry.name.has_value() ? entry.name->size() * 6 : 0);
              if (estimatedBytes > MAX_SINGLE_SAMPLE_BYTES) {
                snap.threadsTruncated = true;
                snap.truncated = true;
                budgetStopped = true;
                snap.gaps.push_back(
                    "Thread snapshot reached the fixed single-sample output budget");
                break;
              }
              snap.threads.push_back(std::move(entry));
            } else {
              snap.threadsTruncated = true;
            }
          }
          te.dwSize = sizeof(te);
          SetLastError(ERROR_SUCCESS);
          if (!Thread32Next(threadSnap.get(), &te)) {
            const DWORD nextErr = GetLastError();
            if (nextErr == ERROR_NO_MORE_FILES) {
              walkComplete = true;
            } else {
              snap.threadsTruncated = true;
              snap.truncated = true;
              snap.gaps.push_back(
                  "Thread32Next stopped unexpectedly (Win32 " +
                  std::to_string(nextErr) + "); total thread count is unknown");
            }
            break;
          }
        }
      } else {
        const DWORD firstErr = GetLastError();
        if (firstErr == ERROR_NO_MORE_FILES) {
          walkComplete = true;
        } else {
          snap.threadsTruncated = true;
          snap.truncated = true;
          snap.gaps.push_back(
              "Thread32First failed (Win32 " + std::to_string(firstErr) +
              "); total thread count is unknown");
        }
      }
      if (walkComplete && !budgetStopped) {
        snap.totalThreads = totalThreads;
      }
      if (snap.threadsTruncated && walkComplete && !budgetStopped) {
        snap.truncated = true;
        snap.gaps.push_back(
            "Thread snapshot truncated at max_threads (" +
            std::to_string(req.maxThreads) + " of " +
            std::to_string(totalThreads) +
            " threads); raise max_threads to retain more threads");
      }
      if (unreadableThreads > 0) {
        snap.truncated = true;
        snap.gaps.push_back(
            "Could not query times for " + std::to_string(unreadableThreads) +
            " thread(s) (exited, reused by another process, or access denied)");
      }
    }
  }

  // 7. Loaded module inventory, using the mapped section's backing-file path.
  if (req.includeModules && hasVmRead) {
    if (isTimedOut(deadline)) {
      return sampleBoundaryError(
          "timeout", "Process sample reached its deadline before module enumeration");
    }
    // Allocate strictly within the caller-controlled max_modules bound before querying.
    std::vector<HMODULE> handles(req.maxModules);
    DWORD neededBytes = 0;
    if (!K32EnumProcessModulesEx(
            process.get(), handles.data(),
            static_cast<DWORD>(handles.size() * sizeof(HMODULE)), &neededBytes,
            LIST_MODULES_ALL)) {
      snap.gaps.push_back("EnumProcessModulesEx failed (Win32 " +
                          std::to_string(GetLastError()) + ")");
      snap.truncated = true;
    } else {
      snap.modulesAvailable = true;
      const uint32_t totalModules =
          static_cast<uint32_t>(neededBytes / sizeof(HMODULE));
      snap.totalModules = totalModules;
      const size_t retainedCount =
          std::min<size_t>(totalModules, handles.size());
      if (totalModules > handles.size()) {
        snap.modulesTruncated = true;
        snap.truncated = true;
        snap.gaps.push_back(
            "Module inventory truncated at max_modules (" +
            std::to_string(req.maxModules) + " of " +
            std::to_string(totalModules) +
            " modules); raise max_modules to retain more modules");
      }
      uint32_t unreadableModules = 0;
      uint32_t missingPathModules = 0;
      uint32_t truncatedPathModules = 0;
      uint32_t missingInfoModules = 0;
      BOOL wow64 = FALSE;
      const bool loaderPathReliable = IsWow64Process(process.get(), &wow64) && !wow64;
      const auto paths = queryModulePathMap(snap);
      std::wstring pathBuf(4096, L'\0');
      snap.modules.reserve(retainedCount);
      for (size_t i = 0; i < retainedCount; ++i) {
        HMODULE mod = handles[i];
        const auto mappedPath = mappedModulePath(process.get(), mod, paths);
        DWORD pathLen = 0;
        // Loader paths are usable for native targets, but WOW64 may record System32
        // for a SysWOW64 image. Do not turn an unavailable mapped path into a guess.
        if (!mappedPath.has_value() && loaderPathReliable) {
          pathLen = K32GetModuleFileNameExW(
              process.get(), mod, pathBuf.data(),
              static_cast<DWORD>(pathBuf.size()));
          while (pathLen >= pathBuf.size() - 1 && pathBuf.size() < 32768) {
            pathBuf.resize(std::min<size_t>(pathBuf.size() * 2, 32768), L'\0');
            pathLen = K32GetModuleFileNameExW(
                process.get(), mod, pathBuf.data(),
                static_cast<DWORD>(pathBuf.size()));
          }
        }
        const bool pathTruncated =
            mappedPath.has_value() ? mappedPath->size() >= 32767
                                  : pathLen > 0 && pathLen >= pathBuf.size() - 1;
        MODULEINFO modInfo{};
        const BOOL hasInfo = K32GetModuleInformation(
            process.get(), mod, &modInfo, sizeof(modInfo));
        if (!mappedPath.has_value() && pathLen == 0 && !hasInfo) {
          ++unreadableModules;
          continue;
        }
        ModuleSample item;
        if (mappedPath.has_value() && !pathTruncated) {
          item.path = *mappedPath;
        } else if (pathLen > 0 && !pathTruncated) {
          item.path = std::wstring(pathBuf.data(), static_cast<size_t>(pathLen));
        } else if (pathTruncated) {
          ++truncatedPathModules;
        } else {
          ++missingPathModules;
        }
        const uintptr_t baseAddr =
            hasInfo ? reinterpret_cast<uintptr_t>(modInfo.lpBaseOfDll)
                    : reinterpret_cast<uintptr_t>(mod);
        item.baseAddress = formatHexAddress(baseAddr);
        if (hasInfo) {
          item.sizeBytes = static_cast<uint64_t>(modInfo.SizeOfImage);
        } else {
          ++missingInfoModules;
        }
        estimatedBytes += 96 + (item.path.has_value() ? item.path->size() * 6 : 0);
        if (estimatedBytes > MAX_SINGLE_SAMPLE_BYTES) {
          snap.modulesTruncated = true;
          snap.truncated = true;
          snap.gaps.push_back(
              "Module inventory reached the fixed single-sample output budget");
          break;
        }
        snap.modules.push_back(std::move(item));
      }
      if (unreadableModules > 0) {
        snap.modulesTruncated = true;
        snap.truncated = true;
        snap.gaps.push_back(
            "Could not query metadata for " + std::to_string(unreadableModules) +
            " loaded module(s)");
      }
      if (missingPathModules > 0) {
        snap.truncated = true;
        snap.gaps.push_back(
            "Could not read file path for " + std::to_string(missingPathModules) +
            " loaded module(s); left unknown");
      }
      if (truncatedPathModules > 0) {
        snap.truncated = true;
        snap.gaps.push_back(
            "Module path exceeded 32768-character buffer for " +
            std::to_string(truncatedPathModules) + " loaded module(s); left unknown");
      }
      if (missingInfoModules > 0) {
        snap.truncated = true;
        snap.gaps.push_back(
            "Could not read image size for " + std::to_string(missingInfoModules) +
            " loaded module(s); left unknown");
      }
    }
  }

  // Re-check process liveness after collecting counters; record observed exit
  // as a structured snapshot fact so single-snapshot and final-probe exits are preserved.
  if (auto deadAfter = checkProcessStillAlive(
          process.get(), "process-exited",
          "Selected process exited during sample collection")) {
    if (deadAfter->code == "process-exited") snap.processExited = true;
    snap.gaps.push_back(deadAfter->message);
    snap.truncated = true;
  }

  SampleOutcome outcome;
  outcome.ok = true;
  outcome.snapshot = std::move(snap);
  return outcome;
}

napi_value getNamedProp(napi_env env, napi_value obj, const char* key) {
  napi_value value = nullptr;
  check(napi_get_named_property(env, obj, key, &value));
  return value;
}

bool hasDefinedProp(napi_env env, napi_value obj, const char* key) {
  bool present = false;
  check(napi_has_named_property(env, obj, key, &present));
  if (!present) return false;
  napi_valuetype type = napi_undefined;
  check(napi_typeof(env, getNamedProp(env, obj, key), &type));
  return type != napi_undefined && type != napi_null;
}

bool boolProp(napi_env env, napi_value value) {
  bool result = false;
  check(napi_get_value_bool(env, value, &result));
  return result;
}

std::string utf8Prop(napi_env env, napi_value value) {
  size_t size = 0;
  check(napi_get_value_string_utf8(env, value, nullptr, 0, &size));
  require(size <= 65536, "Process sample string exceeds limit", L"",
          ERROR_INVALID_PARAMETER);
  std::string out(size + 1, '\0');
  check(napi_get_value_string_utf8(env, value, out.data(), out.size(), &size));
  out.resize(size);
  require(out.find('\0') == std::string::npos,
          "Process sample string contains NUL", L"", ERROR_INVALID_PARAMETER);
  return out;
}

uint64_t positiveIntProp(napi_env env, napi_value value, uint64_t maximum) {
  const double raw = numeric(env, value);
  require(std::isfinite(raw) && raw >= 1.0 && raw <= static_cast<double>(maximum) &&
              std::floor(raw) == raw,
          "Process sample integer argument is out of range", L"",
          ERROR_INVALID_PARAMETER);
  return static_cast<uint64_t>(raw);
}

SampleRequest parseSampleRequest(napi_env env, napi_value reqObj) {
  SampleRequest req;
  req.pid = static_cast<DWORD>(positiveIntProp(
      env, getNamedProp(env, reqObj, "pid"), std::numeric_limits<DWORD>::max()));
  req.executable = wide(env, getNamedProp(env, reqObj, "executable"));
  req.sha256 = utf8Prop(env, getNamedProp(env, reqObj, "sha256"));
  require(req.sha256.size() == 64, "Invalid target SHA-256 length", L"",
          ERROR_INVALID_PARAMETER);
  if (hasDefinedProp(env, reqObj, "launch_time")) {
    const double lt = numeric(env, getNamedProp(env, reqObj, "launch_time"));
    require(std::isfinite(lt), "Invalid launch_time", L"", ERROR_INVALID_PARAMETER);
    req.launchTime = lt;
  }
  if (hasDefinedProp(env, reqObj, "mapped_nt_path")) {
    req.mappedNtPath = wide(env, getNamedProp(env, reqObj, "mapped_nt_path"));
  }
  req.includeThreads = boolProp(env, getNamedProp(env, reqObj, "include_threads"));
  req.includeModules = boolProp(env, getNamedProp(env, reqObj, "include_modules"));
  req.maxThreads = static_cast<uint32_t>(positiveIntProp(
      env, getNamedProp(env, reqObj, "max_threads"), 4096ULL));
  req.maxModules = static_cast<uint32_t>(positiveIntProp(
      env, getNamedProp(env, reqObj, "max_modules"), 4096ULL));
  if (hasDefinedProp(env, reqObj, "timeout_ms")) {
    req.timeoutMs = positiveIntProp(
        env, getNamedProp(env, reqObj, "timeout_ms"), 2147483647ULL);
  }
  return req;
}

napi_value serializeSampleOutcome(napi_env env, const SampleOutcome& outcome) {
  napi_value root = object(env);
  if (!outcome.ok || !outcome.snapshot.has_value()) {
    const auto& boundary = outcome.boundary.value_or(
        BoundaryFailure{"sample-failed", "Windows process sampling failed"});
    set(env, root, "ok", boolean(env, false));
    set(env, root, "code", string(env, boundary.code));
    set(env, root, "message", string(env, boundary.message));
    return root;
  }

  const SampleSnapshot& snap = *outcome.snapshot;
  set(env, root, "ok", boolean(env, true));

  napi_value res = object(env);
  set(env, res, "pid", number(env, static_cast<double>(snap.pid)));
  set(env, res, "executable", string(env, snap.executable));
  set(env, res, "launch_time", number(env, snap.launchTime));
  set(env, res, "mapped_nt_path", string(env, snap.mappedNtPath));
  set(env, res, "windows_directory",
      snap.windowsDirectory.empty() ? null(env)
                                    : string(env, snap.windowsDirectory));

  if (snap.memory.has_value()) {
    napi_value mem = object(env);
    set(env, mem, "private_usage_bytes",
        number(env, static_cast<double>(snap.memory->privateUsageBytes)));
    set(env, mem, "working_set_bytes",
        number(env, static_cast<double>(snap.memory->workingSetBytes)));
    set(env, mem, "peak_working_set_bytes",
        number(env, static_cast<double>(snap.memory->peakWorkingSetBytes)));
    set(env, mem, "pagefile_usage_bytes",
        number(env, static_cast<double>(snap.memory->pagefileUsageBytes)));
    set(env, mem, "page_fault_count",
        number(env, static_cast<double>(snap.memory->pageFaultCount)));
    set(env, res, "memory", mem);
  } else {
    set(env, res, "memory", null(env));
  }

  if (snap.cpu.has_value()) {
    napi_value cpu = object(env);
    set(env, cpu, "kernel_time_ms", number(env, snap.cpu->kernelTimeMs));
    set(env, cpu, "user_time_ms", number(env, snap.cpu->userTimeMs));
    set(env, res, "cpu", cpu);
  } else {
    set(env, res, "cpu", null(env));
  }

  set(env, res, "handle_count",
      snap.handleCount.has_value()
          ? number(env, static_cast<double>(*snap.handleCount))
          : null(env));
  set(env, res, "gdi_object_count",
      snap.gdiObjectCount.has_value()
          ? number(env, static_cast<double>(*snap.gdiObjectCount))
          : null(env));
  set(env, res, "user_object_count",
      snap.userObjectCount.has_value()
          ? number(env, static_cast<double>(*snap.userObjectCount))
          : null(env));

  set(env, res, "total_threads",
      snap.totalThreads.has_value()
          ? number(env, static_cast<double>(*snap.totalThreads))
          : null(env));
  set(env, res, "threads_truncated", boolean(env, snap.threadsTruncated));
  napi_value threadsArr = nullptr;
  check(napi_create_array_with_length(env, snap.threads.size(), &threadsArr));
  for (size_t i = 0; i < snap.threads.size(); ++i) {
    const ThreadSample& t = snap.threads[i];
    napi_value item = object(env);
    set(env, item, "tid", number(env, static_cast<double>(t.tid)));
    set(env, item, "creation_time",
        t.creationTime.has_value() ? number(env, *t.creationTime) : null(env));
    set(env, item, "kernel_time_ms",
        t.kernelTimeMs.has_value() ? number(env, *t.kernelTimeMs) : null(env));
    set(env, item, "user_time_ms",
        t.userTimeMs.has_value() ? number(env, *t.userTimeMs) : null(env));
    set(env, item, "name",
        t.name.has_value() ? string(env, *t.name) : null(env));
    check(napi_set_element(env, threadsArr, static_cast<uint32_t>(i), item));
  }
  set(env, res, "threads", threadsArr);

  set(env, res, "modules_available", boolean(env, snap.modulesAvailable));
  set(env, res, "total_modules",
      snap.totalModules.has_value()
          ? number(env, static_cast<double>(*snap.totalModules))
          : null(env));
  set(env, res, "modules_truncated", boolean(env, snap.modulesTruncated));
  napi_value modulesArr = nullptr;
  check(napi_create_array_with_length(env, snap.modules.size(), &modulesArr));
  for (size_t i = 0; i < snap.modules.size(); ++i) {
    const ModuleSample& m = snap.modules[i];
    napi_value item = object(env);
    set(env, item, "path",
        m.path.has_value() ? string(env, *m.path) : null(env));
    set(env, item, "base_address", string(env, m.baseAddress));
    set(env, item, "size_bytes",
        m.sizeBytes.has_value()
            ? number(env, static_cast<double>(*m.sizeBytes))
            : null(env));
    check(napi_set_element(env, modulesArr, static_cast<uint32_t>(i), item));
  }
  set(env, res, "modules", modulesArr);
  set(env, res, "process_exited", boolean(env, snap.processExited));

  set(env, res, "truncated", boolean(env, snap.truncated));
  napi_value gapsArr = nullptr;
  check(napi_create_array_with_length(env, snap.gaps.size(), &gapsArr));
  for (size_t i = 0; i < snap.gaps.size(); ++i) {
    check(napi_set_element(env, gapsArr, static_cast<uint32_t>(i),
                           string(env, snap.gaps[i])));
  }
  set(env, res, "gaps", gapsArr);

  set(env, root, "result", res);
  return root;
}

struct ProcessSampleWork {
  napi_env env = nullptr;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
  SampleRequest request;
  SampleOutcome outcome;
  std::optional<Failure> failure;

  ProcessSampleWork(napi_env envValue, SampleRequest req)
      : env(envValue), request(std::move(req)) {}
};

void executeProcessSampleWork(napi_env, void* pointer) noexcept {
  auto& work = *static_cast<ProcessSampleWork*>(pointer);
  try {
    work.outcome = executeSampleSnapshot(work.request);
  } catch (const Failure& failure) {
    work.failure = failure;
  } catch (const std::exception& error) {
    work.failure = Failure(error.what(), L"", ERROR_GEN_FAILURE);
  } catch (...) {
    work.failure =
        Failure("Unknown Windows process sampling failure", L"", ERROR_GEN_FAILURE);
  }
}

void completeProcessSampleWork(napi_env env, napi_status status,
                               void* pointer) noexcept {
  std::unique_ptr<ProcessSampleWork> work(
      static_cast<ProcessSampleWork*>(pointer));
  if (work->work != nullptr) napi_delete_async_work(env, work->work);
  try {
    if (work->failure.has_value()) throw *work->failure;
    if (work->outcome.ok || work->outcome.boundary.has_value()) {
      napi_value payload = serializeSampleOutcome(env, work->outcome);
      check(napi_resolve_deferred(env, work->deferred, payload));
      return;
    }
    require(status == napi_ok, "Windows process sampling was cancelled", L"",
            ERROR_OPERATION_ABORTED);
    napi_value payload = serializeSampleOutcome(env, work->outcome);
    check(napi_resolve_deferred(env, work->deferred, payload));
  } catch (const Failure& failure) {
    deliverFailure(env, work->deferred, failure);
  } catch (const std::exception& error) {
    deliverFailure(env, work->deferred,
                   Failure(error.what(), L"", ERROR_GEN_FAILURE));
  } catch (...) {
    deliverFailure(env, work->deferred,
                   Failure("Unknown process sampling completion failure", L"",
                           ERROR_GEN_FAILURE));
  }
}

}  // namespace

napi_value processSampleCall(napi_env env, const std::wstring& operation,
                             const std::vector<napi_value>& args) {
  if (operation == L"process_sample_snapshot") {
    require(args.size() == 1,
            "process_sample_snapshot requires one request object", L"",
            ERROR_INVALID_PARAMETER);
    SampleRequest request = parseSampleRequest(env, args[0]);
    auto work = std::make_unique<ProcessSampleWork>(env, std::move(request));
    napi_value promise = nullptr;
    check(napi_create_promise(env, &work->deferred, &promise));
    const auto label =
        string(env, std::string("REA Windows read-only process sampling"));
    try {
      check(napi_create_async_work(env, nullptr, label, executeProcessSampleWork,
                                   completeProcessSampleWork, work.get(),
                                   &work->work));
      check(napi_queue_async_work(env, work->work));
    } catch (...) {
      if (work->work != nullptr) napi_delete_async_work(env, work->work);
      throw;
    }
    work.release();
    return promise;
  }
  throw Failure("Unknown process sampling operation", L"",
                ERROR_INVALID_PARAMETER);
}

}  // namespace rea
