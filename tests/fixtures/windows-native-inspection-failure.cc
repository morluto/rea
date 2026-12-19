#include "../../native/windows/src/authority.hpp"
#include <atomic>

static bool deniesProbeWrite() {
  wchar_t enabled[2];
  return GetEnvironmentVariableW(L"REA_NATIVE_INSPECTION_WRITE_FAILURE", enabled, 2) > 0;
}

static BOOL fixtureWriteFile(HANDLE handle, LPCVOID bytes, DWORD count,
                             LPDWORD written, LPOVERLAPPED overlapped) {
  static std::atomic_flag failed = ATOMIC_FLAG_INIT;
  if (deniesProbeWrite() && !failed.test_and_set()) {
    SetLastError(ERROR_ACCESS_DENIED);
    return FALSE;
  }
  return WriteFile(handle, bytes, count, written, overlapped);
}

static BOOL fixtureDisposition(HANDLE handle, FILE_INFO_BY_HANDLE_CLASS kind,
                               LPVOID value, DWORD size) {
  static std::atomic_flag failed = ATOMIC_FLAG_INIT;
  if (!deniesProbeWrite() && kind == FileDispositionInfo && !failed.test_and_set()) {
    SetLastError(ERROR_ACCESS_DENIED);
    return FALSE;
  }
  return SetFileInformationByHandle(handle, kind, value, size);
}

static DWORD inspectionSecurityInfo(HANDLE handle, SE_OBJECT_TYPE kind,
                                    SECURITY_INFORMATION information,
                                    PSID* owner, PSID* group, PACL* dacl, PACL* sacl,
                                    PSECURITY_DESCRIPTOR* descriptor) {
  static std::atomic_flag failed = ATOMIC_FLAG_INIT;
  wchar_t enabled[2];
  if (GetEnvironmentVariableW(L"REA_NATIVE_CREATION_FAILURE", enabled, 2) > 0 &&
      !failed.test_and_set()) return ERROR_ACCESS_DENIED;
  return GetSecurityInfo(handle, kind, information, owner, group, dacl, sacl, descriptor);
}

#define SetFileInformationByHandle fixtureDisposition
#define GetSecurityInfo inspectionSecurityInfo
#define WriteFile fixtureWriteFile
#include "../../native/windows/src/filesystem.cc"
