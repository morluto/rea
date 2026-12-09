#pragma once

#include "authority.hpp"

#include <winternl.h>

#include <chrono>
#include <cstring>
#include <optional>
#include <string>
#include <vector>

namespace rea {

namespace process_identity {

constexpr uint64_t MAX_EXECUTABLE_IDENTITY_BYTES = 256ULL * 1024 * 1024;
constexpr uint64_t WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000ULL;

constexpr ULONG PROCESS_IMAGE_INFORMATION_CLASS = 37;
constexpr ULONG MEMORY_BASIC_INFORMATION_CLASS = 0;
constexpr ULONG MEMORY_MAPPED_FILENAME_INFORMATION_CLASS = 2;
constexpr ULONG OBJECT_NAME_INFORMATION_CLASS = 1;
constexpr NTSTATUS STATUS_ACCESS_DENIED_NT = static_cast<NTSTATUS>(0xC0000022L);

using SteadyClock = std::chrono::steady_clock;
using TimePoint = SteadyClock::time_point;

typedef NTSTATUS(NTAPI* PFN_NtQueryInformationProcess)(HANDLE, ULONG, PVOID,
                                                       ULONG, PULONG);
typedef NTSTATUS(NTAPI* PFN_NtQueryVirtualMemory)(HANDLE, PVOID, ULONG, PVOID,
                                                  SIZE_T, PSIZE_T);
typedef NTSTATUS(NTAPI* PFN_NtQueryObject)(HANDLE, ULONG, PVOID, ULONG, PULONG);

struct SectionImageInformation {
  PVOID TransferAddress;
  ULONG ZeroBits;
  SIZE_T MaximumStackSize;
  SIZE_T CommittedStackSize;
  ULONG SubSystemType;
  USHORT SubSystemMinorVersion;
  USHORT SubSystemMajorVersion;
  USHORT MajorOperatingSystemVersion;
  USHORT MinorOperatingSystemVersion;
  USHORT ImageCharacteristics;
  USHORT DllCharacteristics;
  USHORT Machine;
  BOOLEAN ImageContainsCode;
  UCHAR ImageFlags;
  ULONG LoaderFlags;
  ULONG ImageFileSize;
  ULONG CheckSum;
};

struct BoundaryFailure {
  std::string code;
  std::string message;
};

struct PeHeaderIdentity {
  USHORT machine = 0;
  USHORT characteristics = 0;
  USHORT subsystem = 0;
  USHORT dllCharacteristics = 0;
  ULONG checkSum = 0;
};

struct HashedFileFacts {
  std::string sha256;
  bool exceededLimit = false;
  bool timedOut = false;
  std::optional<PeHeaderIdentity> pe;
};

template <typename T>
struct NtQueryResult {
  std::optional<T> value;
  bool accessDenied = false;
};

struct VerifiedProcessImage {
  double launchTime = 0;
  std::wstring mappedNtPath;
};

inline bool isTimedOut(TimePoint deadline) noexcept {
  return SteadyClock::now() >= deadline;
}

inline DWORD remainingTimeoutMs(TimePoint deadline, DWORD maxCapMs) noexcept {
  const auto now = SteadyClock::now();
  if (now >= deadline) return 0;
  const auto remaining =
      std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
  if (remaining <= 0) return 0;
  return static_cast<DWORD>(
      std::min<int64_t>(remaining, static_cast<int64_t>(maxCapMs)));
}

inline std::string toUtf8(const std::wstring& text) {
  if (text.empty()) return {};
  const int needed = WideCharToMultiByte(
      CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(
      CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), needed, nullptr, nullptr);
  return out;
}

inline std::string hexDigest(const std::array<unsigned char, 32>& digest) {
  static constexpr char HEX[] = "0123456789abcdef";
  std::string out;
  out.reserve(64);
  for (unsigned char byte : digest) {
    out.push_back(HEX[byte >> 4]);
    out.push_back(HEX[byte & 0x0f]);
  }
  return out;
}

inline std::optional<PeHeaderIdentity> parsePeHeaderIdentity(
    const std::vector<unsigned char>& prefix) {
  if (prefix.size() < 64 || prefix[0] != 'M' || prefix[1] != 'Z') return std::nullopt;
  uint32_t peOffset = 0;
  std::memcpy(&peOffset, prefix.data() + 0x3c, sizeof(peOffset));
  if (peOffset > prefix.size() || prefix.size() - peOffset < 24) return std::nullopt;
  if (std::memcmp(prefix.data() + peOffset, "PE\0\0", 4) != 0) return std::nullopt;
  PeHeaderIdentity id{};
  std::memcpy(&id.machine, prefix.data() + peOffset + 4, sizeof(id.machine));
  uint16_t optSize = 0;
  std::memcpy(&optSize, prefix.data() + peOffset + 20, sizeof(optSize));
  std::memcpy(&id.characteristics, prefix.data() + peOffset + 22, sizeof(id.characteristics));
  const size_t optOffset = static_cast<size_t>(peOffset) + 24;
  if (optSize < 72 || optOffset > prefix.size() || prefix.size() - optOffset < 72)
    return std::nullopt;
  uint16_t magic = 0;
  std::memcpy(&magic, prefix.data() + optOffset, sizeof(magic));
  if (magic != 0x10b && magic != 0x20b) return std::nullopt;
  std::memcpy(&id.checkSum, prefix.data() + optOffset + 64, sizeof(id.checkSum));
  std::memcpy(&id.subsystem, prefix.data() + optOffset + 68, sizeof(id.subsystem));
  std::memcpy(&id.dllCharacteristics, prefix.data() + optOffset + 70,
              sizeof(id.dllCharacteristics));
  return id;
}

inline HashedFileFacts hashPinnedExecutable(HANDLE file, const std::wstring& path,
                                            TimePoint deadline) {
  BCRYPT_ALG_HANDLE algorithm = nullptr;
  require(BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0,
          "Initialize executable SHA-256 failed", path, ERROR_GEN_FAILURE);
  struct Algorithm {
    BCRYPT_ALG_HANDLE handle;
    ~Algorithm() { BCryptCloseAlgorithmProvider(handle, 0); }
  } algorithmOwner{algorithm};
  BCRYPT_HASH_HANDLE hash = nullptr;
  require(BCryptCreateHash(algorithm, &hash, nullptr, 0, nullptr, 0, 0) == 0,
          "Create executable SHA-256 state failed", path, ERROR_GEN_FAILURE);
  struct Hash {
    BCRYPT_HASH_HANDLE handle;
    ~Hash() { BCryptDestroyHash(handle); }
  } hashOwner{hash};
  std::array<unsigned char, 65536> buffer;
  std::vector<unsigned char> headerPrefix;
  headerPrefix.reserve(65536);
  uint64_t total = 0;
  while (true) {
    if (isTimedOut(deadline)) {
      return HashedFileFacts{{}, false, true, std::nullopt};
    }
    DWORD count = 0;
    require(ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &count, nullptr),
            "Read executable bytes failed", path);
    if (count == 0) break;
    total += count;
    if (total > MAX_EXECUTABLE_IDENTITY_BYTES) {
      return HashedFileFacts{{}, true, false, std::nullopt};
    }
    if (headerPrefix.size() < 65536) {
      const size_t keep = std::min<size_t>(count, 65536 - headerPrefix.size());
      headerPrefix.insert(headerPrefix.end(), buffer.data(), buffer.data() + keep);
    }
    require(BCryptHashData(hash, buffer.data(), count, 0) == 0,
            "Hash executable bytes failed", path, ERROR_GEN_FAILURE);
  }
  std::array<unsigned char, 32> digest{};
  require(BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0) == 0,
          "Finish executable SHA-256 failed", path, ERROR_GEN_FAILURE);
  return HashedFileFacts{hexDigest(digest), false, false,
                         parsePeHeaderIdentity(headerPrefix)};
}

inline std::optional<std::wstring> queryObjectNtPath(HANDLE handle) {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll == nullptr) return std::nullopt;
  auto fn = reinterpret_cast<PFN_NtQueryObject>(
      reinterpret_cast<void*>(GetProcAddress(ntdll, "NtQueryObject")));
  if (fn == nullptr) return std::nullopt;
  std::vector<unsigned char> buffer(4096);
  ULONG returned = 0;
  NTSTATUS status = fn(handle, OBJECT_NAME_INFORMATION_CLASS, buffer.data(),
                       static_cast<ULONG>(buffer.size()), &returned);
  if ((status == static_cast<NTSTATUS>(0xC0000004L) ||
       status == static_cast<NTSTATUS>(0x80000005L)) &&
      returned > buffer.size() && returned <= 131072) {
    buffer.resize(returned);
    status = fn(handle, OBJECT_NAME_INFORMATION_CLASS, buffer.data(),
                static_cast<ULONG>(buffer.size()), &returned);
  }
  if (status != 0) return std::nullopt;
  const auto* name = reinterpret_cast<const UNICODE_STRING*>(buffer.data());
  if (name->Buffer == nullptr || name->Length == 0) return std::nullopt;
  return std::wstring(name->Buffer, name->Length / sizeof(wchar_t));
}

inline NtQueryResult<SectionImageInformation> queryProcessImageInfo(HANDLE process) {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll == nullptr) return {};
  auto fn = reinterpret_cast<PFN_NtQueryInformationProcess>(
      reinterpret_cast<void*>(GetProcAddress(ntdll, "NtQueryInformationProcess")));
  if (fn == nullptr) return {};
  SectionImageInformation info{};
  ULONG returned = 0;
  const NTSTATUS status =
      fn(process, PROCESS_IMAGE_INFORMATION_CLASS, &info, sizeof(info), &returned);
  if (status == STATUS_ACCESS_DENIED_NT) return {std::nullopt, true};
  if (status != 0) return {};
  return {info, false};
}

inline NtQueryResult<PVOID> queryMappedImageBase(HANDLE process, PVOID address) {
  if (address == nullptr) return {};
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll == nullptr) return {};
  auto fn = reinterpret_cast<PFN_NtQueryVirtualMemory>(
      reinterpret_cast<void*>(GetProcAddress(ntdll, "NtQueryVirtualMemory")));
  if (fn == nullptr) return {};
  MEMORY_BASIC_INFORMATION mbi{};
  SIZE_T returned = 0;
  const NTSTATUS status = fn(process, address, MEMORY_BASIC_INFORMATION_CLASS,
                             &mbi, sizeof(mbi), &returned);
  if (status == STATUS_ACCESS_DENIED_NT) return {std::nullopt, true};
  if (status != 0 || mbi.State != MEM_COMMIT || mbi.Type != MEM_IMAGE ||
      mbi.AllocationBase == nullptr) {
    return {};
  }
  return {mbi.AllocationBase, false};
}

inline NtQueryResult<std::wstring> queryMappedImageNtPath(HANDLE process, PVOID address) {
  if (address == nullptr) return {};
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll == nullptr) return {};
  auto fn = reinterpret_cast<PFN_NtQueryVirtualMemory>(
      reinterpret_cast<void*>(GetProcAddress(ntdll, "NtQueryVirtualMemory")));
  if (fn == nullptr) return {};
  std::vector<unsigned char> buffer(4096);
  SIZE_T returned = 0;
  NTSTATUS status = fn(process, address, MEMORY_MAPPED_FILENAME_INFORMATION_CLASS,
                       buffer.data(), buffer.size(), &returned);
  if ((status == static_cast<NTSTATUS>(0xC0000004L) ||
       status == static_cast<NTSTATUS>(0x80000005L)) &&
      returned > buffer.size() && returned <= 131072) {
    buffer.resize(returned);
    status = fn(process, address, MEMORY_MAPPED_FILENAME_INFORMATION_CLASS,
                buffer.data(), buffer.size(), &returned);
  }
  if (status == STATUS_ACCESS_DENIED_NT) return {std::nullopt, true};
  if (status != 0) return {};
  const auto* name = reinterpret_cast<const UNICODE_STRING*>(buffer.data());
  if (name->Buffer == nullptr || name->Length == 0) return {};
  return {std::wstring(name->Buffer, name->Length / sizeof(wchar_t)), false};
}

inline bool verifyFileIdentityMatch(HANDLE first, HANDLE second) {
  BY_HANDLE_FILE_INFORMATION firstInfo{};
  BY_HANDLE_FILE_INFORMATION secondInfo{};
  if (!GetFileInformationByHandle(first, &firstInfo) ||
      !GetFileInformationByHandle(second, &secondInfo)) {
    return false;
  }
  if (firstInfo.dwVolumeSerialNumber != secondInfo.dwVolumeSerialNumber ||
      firstInfo.nFileIndexHigh != secondInfo.nFileIndexHigh ||
      firstInfo.nFileIndexLow != secondInfo.nFileIndexLow) {
    return false;
  }
  struct FileId128Info {
    ULONGLONG volumeSerialNumber;
    unsigned char fileId[16];
  };
  constexpr FILE_INFO_BY_HANDLE_CLASS FILE_ID_INFO_CLASS =
      static_cast<FILE_INFO_BY_HANDLE_CLASS>(0x12);
  FileId128Info firstId{};
  FileId128Info secondId{};
  const BOOL hasFirstId = GetFileInformationByHandleEx(
      first, FILE_ID_INFO_CLASS, &firstId, sizeof(firstId));
  const BOOL hasSecondId = GetFileInformationByHandleEx(
      second, FILE_ID_INFO_CLASS, &secondId, sizeof(secondId));
  if (hasFirstId && hasSecondId) {
    return firstId.volumeSerialNumber == secondId.volumeSerialNumber &&
           std::memcmp(firstId.fileId, secondId.fileId, sizeof(firstId.fileId)) == 0;
  }
  return !hasFirstId && !hasSecondId;
}

inline bool sameNtPath(const std::wstring& a, const std::wstring& b) {
  if (a.size() != b.size()) return false;
  return CompareStringOrdinal(a.data(), static_cast<int>(a.size()),
                              b.data(), static_cast<int>(b.size()), TRUE) == CSTR_EQUAL;
}

inline std::optional<BoundaryFailure> checkProcessStillAlive(
    HANDLE process, const char* exitedCode, const char* exitedMessage) {
  const DWORD wait = WaitForSingleObject(process, 0);
  if (wait == WAIT_TIMEOUT) return std::nullopt;
  if (wait == WAIT_OBJECT_0) return BoundaryFailure{exitedCode, exitedMessage};
  const DWORD err = GetLastError();
  return BoundaryFailure{
      "process-identity-unavailable",
      "Cannot verify whether the selected process is still running (WaitForSingleObject returned " +
          std::to_string(wait) + ", Win32 " + std::to_string(err) + ")"};
}

inline std::optional<BoundaryFailure> queryLaunchTime(HANDLE process,
                                                      double& outLaunchTime) {
  FILETIME creation{}, exitTime{}, kernel{}, user{};
  if (!GetProcessTimes(process, &creation, &exitTime, &kernel, &user)) {
    return BoundaryFailure{
        "process-identity-unavailable",
        "Selected process does not expose a creation time; stable PID reuse checks are unavailable"};
  }
  const uint64_t ticks =
      (static_cast<uint64_t>(creation.dwHighDateTime) << 32) |
      static_cast<uint64_t>(creation.dwLowDateTime);
  if (ticks < WINDOWS_TO_UNIX_EPOCH_TICKS) {
    return BoundaryFailure{
        "process-identity-unavailable",
        "Selected process creation time is outside the Unix epoch"};
  }
  outLaunchTime =
      static_cast<double>(ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10000000.0;
  return std::nullopt;
}

// Verify that `process` is alive, matches optional `expectedLaunchTime`, and
// its live MEM_IMAGE backing section matches the pinned `executable` + `sha256`
// (or matches a previously verified `expectedMappedNtPath` when `expectedLaunchTime`
// and `expectedMappedNtPath` are both already established for subsequent samples).
inline std::optional<BoundaryFailure> verifyTargetExecutableIdentity(
    HANDLE process, const std::wstring& executable, const std::string& sha256,
    const std::optional<double>& expectedLaunchTime,
    const std::optional<std::wstring>& expectedMappedNtPath,
    TimePoint deadline, VerifiedProcessImage& verified) {
  if (auto dead = checkProcessStillAlive(process, "pid-not-application",
                                         "Selected process has already exited")) {
    return dead;
  }

  double launchTime = 0;
  if (auto ltErr = queryLaunchTime(process, launchTime)) return ltErr;
  if (expectedLaunchTime.has_value() && *expectedLaunchTime != launchTime) {
    return BoundaryFailure{"process-replaced", "Selected process was replaced"};
  }

  const auto imageInfo = queryProcessImageInfo(process);
  if (imageInfo.accessDenied) {
    return BoundaryFailure{
        "process-access-denied",
        "Access denied while querying running process image section metadata"};
  }
  if (!imageInfo.value.has_value() || imageInfo.value->TransferAddress == nullptr) {
    return BoundaryFailure{
        "process-identity-unavailable",
        "Cannot query running process image section metadata"};
  }
  const auto imageBase =
      queryMappedImageBase(process, imageInfo.value->TransferAddress);
  if (imageBase.accessDenied) {
    return BoundaryFailure{
        "process-access-denied",
        "Access denied while querying running process mapped image section"};
  }
  if (!imageBase.value.has_value()) {
    return BoundaryFailure{
        "application-executable-unavailable",
        "Cannot confirm live MEM_IMAGE backing section of the selected process"};
  }
  const auto mappedNtPathBefore =
      queryMappedImageNtPath(process, *imageBase.value);
  if (mappedNtPathBefore.accessDenied) {
    return BoundaryFailure{
        "process-access-denied",
        "Access denied while querying live mapped backing file of the selected process"};
  }
  if (!mappedNtPathBefore.value.has_value()) {
    return BoundaryFailure{
        "application-executable-unavailable",
        "Cannot query live mapped backing file of the selected process image"};
  }

  // Fast re-verification path for subsequent intervals of an already pinned process:
  // launch_time proves no PID reuse and mapped NT path proves the live MEM_IMAGE
  // backing file was not renamed or relocated.
  if (expectedLaunchTime.has_value() && expectedMappedNtPath.has_value() &&
      !expectedMappedNtPath->empty()) {
    if (!sameNtPath(*mappedNtPathBefore.value, *expectedMappedNtPath)) {
      return BoundaryFailure{
          "target-mismatch",
          "Running process mapped executable image changed during observation"};
    }
    verified.launchTime = launchTime;
    verified.mappedNtPath = *mappedNtPathBefore.value;
    return std::nullopt;
  }

  // Full backing-file verification: pin the active target file with FILE_SHARE_READ
  // only, verify canonical NT path + volume/file ID + PE header + SHA-256, and
  // re-confirm the live mapped path after hashing.
  const std::wstring normalizedTarget = ordinaryDriveSeparators(executable);
  Handle targetFile(CreateFileW(
      normalizedTarget.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
      OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (!targetFile.valid()) {
    return BoundaryFailure{
        "executable-path-unavailable",
        "Active target executable path cannot be pinned read-only for identity verification"};
  }
  const auto targetNtPath = queryObjectNtPath(targetFile.get());
  if (!targetNtPath.has_value()) {
    return BoundaryFailure{
        "executable-path-unavailable",
        "Cannot resolve canonical NT object name for active target executable"};
  }
  if (!sameNtPath(*mappedNtPathBefore.value, *targetNtPath)) {
    return BoundaryFailure{
        "target-mismatch",
        "Selected PID mapped executable image " + toUtf8(*mappedNtPathBefore.value) +
            " differs from active target " + toUtf8(*targetNtPath)};
  }
  const std::wstring globalRootMappedPath =
      L"\\\\?\\GLOBALROOT" + *mappedNtPathBefore.value;
  Handle mappedFile(CreateFileW(
      globalRootMappedPath.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
      OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (!mappedFile.valid() ||
      !verifyFileIdentityMatch(targetFile.get(), mappedFile.get())) {
    return BoundaryFailure{
        "target-mismatch",
        "Running process mapped backing file identity does not match the pinned active target"};
  }

  LARGE_INTEGER fileSize{};
  if (!GetFileSizeEx(targetFile.get(), &fileSize) || fileSize.QuadPart < 0 ||
      static_cast<uint64_t>(fileSize.QuadPart) > MAX_EXECUTABLE_IDENTITY_BYTES) {
    return BoundaryFailure{
        "target-limit",
        "Running executable exceeds the 256 MiB identity-check budget"};
  }

  const HashedFileFacts hashed =
      hashPinnedExecutable(targetFile.get(), normalizedTarget, deadline);
  if (hashed.timedOut) {
    return BoundaryFailure{
        "timeout",
        "Operation reached its deadline during executable identity verification"};
  }
  if (hashed.exceededLimit) {
    return BoundaryFailure{
        "target-limit",
        "Running executable exceeds the 256 MiB identity-check budget"};
  }
  if (!hashed.pe.has_value() ||
      hashed.pe->machine != imageInfo.value->Machine ||
      hashed.pe->characteristics != imageInfo.value->ImageCharacteristics ||
      hashed.pe->subsystem != imageInfo.value->SubSystemType ||
      hashed.pe->dllCharacteristics != imageInfo.value->DllCharacteristics ||
      hashed.pe->checkSum != imageInfo.value->CheckSum) {
    return BoundaryFailure{
        "target-mismatch",
        "Running process image header metadata differs from active target executable"};
  }
  if (hashed.sha256 != sha256) {
    return BoundaryFailure{
        "target-mismatch",
        "Running executable bytes differ from the active target digest"};
  }
  const auto mappedNtPathAfter =
      queryMappedImageNtPath(process, *imageBase.value);
  if (mappedNtPathAfter.accessDenied) {
    return BoundaryFailure{
        "process-access-denied",
        "Access denied while re-verifying mapped backing file of the selected process"};
  }
  if (!mappedNtPathAfter.value.has_value() ||
      !sameNtPath(*mappedNtPathAfter.value, *targetNtPath)) {
    return BoundaryFailure{
        "target-mismatch",
        "Running process mapped executable changed during identity verification"};
  }

  verified.launchTime = launchTime;
  verified.mappedNtPath = *targetNtPath;
  return std::nullopt;
}

}  // namespace process_identity

}  // namespace rea
