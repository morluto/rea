#include "authority.hpp"

#include <winternl.h>
#include <objbase.h>
#include <oleauto.h>
#include <initguid.h>
#include <uiautomation.h>
#include <wincodec.h>

#include <chrono>
#include <cmath>
#include <cstring>
#include <limits>
#include <optional>
#include <sstream>
#include <thread>

namespace rea {

namespace {

constexpr uint64_t MAX_EXECUTABLE_IDENTITY_BYTES = 256ULL * 1024 * 1024;
constexpr size_t MAX_TREE_DEPTH = 32;
// Half of the documented fixed 64 MiB scenario output budget (NATIVE_UI_OUTPUT_WEIGHT = 2).
constexpr size_t MAX_SNAPSHOT_BYTES = 32ULL * 1024 * 1024;
constexpr size_t MAX_SCREENSHOT_PNG_BYTES = 24ULL * 1024 * 1024;
constexpr uint32_t MAX_SCREENSHOT_DIMENSION = 2048;
constexpr uint64_t WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000ULL;

constexpr ULONG PROCESS_IMAGE_INFORMATION_CLASS = 37;
constexpr ULONG MEMORY_BASIC_INFORMATION_CLASS = 0;
constexpr ULONG MEMORY_MAPPED_FILENAME_INFORMATION_CLASS = 2;
constexpr ULONG OBJECT_NAME_INFORMATION_CLASS = 1;
constexpr NTSTATUS STATUS_ACCESS_DENIED_NT = static_cast<NTSTATUS>(0xC0000022L);

using SteadyClock = std::chrono::steady_clock;
using TimePoint = SteadyClock::time_point;

bool isTimedOut(TimePoint deadline) noexcept {
  return SteadyClock::now() >= deadline;
}

DWORD remainingTimeoutMs(TimePoint deadline, DWORD maxCapMs) noexcept {
  const auto now = SteadyClock::now();
  if (now >= deadline) return 0;
  const auto remaining =
      std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
  if (remaining <= 0) return 0;
  return static_cast<DWORD>(
      std::min<int64_t>(remaining, static_cast<int64_t>(maxCapMs)));
}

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

template <typename T>
class ComPtr {
  T* ptr_ = nullptr;

 public:
  ComPtr() noexcept = default;
  ~ComPtr() noexcept { reset(); }
  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;
  ComPtr(ComPtr&& other) noexcept : ptr_(other.ptr_) { other.ptr_ = nullptr; }
  ComPtr& operator=(ComPtr&& other) noexcept {
    if (this != &other) {
      reset();
      ptr_ = other.ptr_;
      other.ptr_ = nullptr;
    }
    return *this;
  }
  T* get() const noexcept { return ptr_; }
  T* operator->() const noexcept { return ptr_; }
  explicit operator bool() const noexcept { return ptr_ != nullptr; }
  T** put() noexcept {
    reset();
    return &ptr_;
  }
  void reset(T* next = nullptr) noexcept {
    if (ptr_ != nullptr) ptr_->Release();
    ptr_ = next;
  }
};

class Bstr {
  BSTR value_ = nullptr;

 public:
  Bstr() noexcept = default;
  explicit Bstr(const std::wstring& text)
      : value_(SysAllocStringLen(text.data(), static_cast<UINT>(text.size()))) {}
  ~Bstr() noexcept { reset(); }
  Bstr(const Bstr&) = delete;
  Bstr& operator=(const Bstr&) = delete;
  BSTR get() const noexcept { return value_; }
  BSTR* put() noexcept {
    reset();
    return &value_;
  }
  void reset() noexcept {
    if (value_ != nullptr) {
      SysFreeString(value_);
      value_ = nullptr;
    }
  }
  std::wstring str() const {
    if (value_ == nullptr) return L"";
    return std::wstring(value_, SysStringLen(value_));
  }
};

struct ComScope {
  bool active = false;
  explicit ComScope(DWORD flags) noexcept {
    const HRESULT hr = CoInitializeEx(nullptr, flags);
    active = SUCCEEDED(hr);
  }
  ~ComScope() noexcept {
    if (active) CoUninitialize();
  }
  ComScope(const ComScope&) = delete;
  ComScope& operator=(const ComScope&) = delete;
};

struct BoundaryFailure {
  std::string code;
  std::string message;
};

struct UiActionRequest {
  std::string kind;
  std::vector<uint32_t> path;
  std::string direction;
  std::wstring text;
};

struct UiObserveRequest {
  DWORD pid = 0;
  uint64_t windowId = 0;
  std::wstring executable;
  std::string sha256;
  std::optional<double> launchTime;
  bool screenshot = true;
  bool accessibility = true;
  uint32_t maxNodes = 500;
  uint64_t timeoutMs = 180000ULL;
  std::optional<UiActionRequest> action;
};

enum class NodeValueKind { Null, String, Number, Bool };

struct NodeBounds {
  double x = 0;
  double y = 0;
  double width = 0;
  double height = 0;
};

struct UiNode {
  std::vector<uint32_t> path;
  std::optional<std::string> role;
  std::optional<std::wstring> title;
  NodeValueKind valueKind = NodeValueKind::Null;
  std::wstring valueString;
  double valueNumber = 0;
  bool valueBool = false;
  std::vector<std::string> actions;
  std::optional<uint32_t> childrenCount;
  std::optional<std::wstring> automationId;
  std::optional<std::wstring> className;
  std::optional<int32_t> controlId;
  std::optional<bool> isEnabled;
  std::optional<NodeBounds> bounds;
};

struct UiScreenshot {
  std::string base64;
  std::string sha256;
  uint32_t width = 0;
  uint32_t height = 0;
};

struct UiSnapshot {
  DWORD pid = 0;
  uint64_t windowId = 0;
  std::wstring executable;
  double launchTime = 0;
  std::wstring title;
  std::wstring windowClassName;
  std::vector<UiNode> nodes;
  bool truncated = false;
  std::optional<UiScreenshot> screenshot;
  std::vector<std::string> gaps;
};

struct UiOutcome {
  bool ok = false;
  std::optional<UiSnapshot> snapshot;
  std::optional<BoundaryFailure> boundary;
};

std::string toUtf8(const std::wstring& text) {
  if (text.empty()) return {};
  const int needed = WideCharToMultiByte(
      CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(
      CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), needed, nullptr, nullptr);
  return out;
}

std::string hexDigest(const std::array<unsigned char, 32>& digest) {
  static constexpr char HEX[] = "0123456789abcdef";
  std::string out;
  out.reserve(64);
  for (unsigned char byte : digest) {
    out.push_back(HEX[byte >> 4]);
    out.push_back(HEX[byte & 0x0f]);
  }
  return out;
}

std::string sha256Buffer(const unsigned char* data, size_t size) {
  BCRYPT_ALG_HANDLE algorithm = nullptr;
  require(BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0,
          "Initialize SHA-256 algorithm failed", L"", ERROR_GEN_FAILURE);
  struct Algorithm {
    BCRYPT_ALG_HANDLE handle;
    ~Algorithm() { BCryptCloseAlgorithmProvider(handle, 0); }
  } algorithmOwner{algorithm};
  BCRYPT_HASH_HANDLE hash = nullptr;
  require(BCryptCreateHash(algorithm, &hash, nullptr, 0, nullptr, 0, 0) == 0,
          "Create SHA-256 state failed", L"", ERROR_GEN_FAILURE);
  struct Hash {
    BCRYPT_HASH_HANDLE handle;
    ~Hash() { BCryptDestroyHash(handle); }
  } hashOwner{hash};
  constexpr size_t CHUNK = 1024 * 1024;
  size_t offset = 0;
  while (offset < size) {
    const size_t step = std::min(CHUNK, size - offset);
    require(BCryptHashData(hash, const_cast<PUCHAR>(data + offset),
                           static_cast<ULONG>(step), 0) == 0,
            "Hash buffer bytes failed", L"", ERROR_GEN_FAILURE);
    offset += step;
  }
  std::array<unsigned char, 32> digest{};
  require(BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0) == 0,
          "Finish SHA-256 hash failed", L"", ERROR_GEN_FAILURE);
  return hexDigest(digest);
}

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

std::optional<PeHeaderIdentity> parsePeHeaderIdentity(const std::vector<unsigned char>& prefix) {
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

HashedFileFacts hashPinnedExecutable(HANDLE file, const std::wstring& path,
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

template <typename T>
struct NtQueryResult {
  std::optional<T> value;
  bool accessDenied = false;
};

std::optional<std::wstring> queryObjectNtPath(HANDLE handle) {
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

NtQueryResult<SectionImageInformation> queryProcessImageInfo(HANDLE process) {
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

NtQueryResult<PVOID> queryMappedImageBase(HANDLE process, PVOID address) {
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

NtQueryResult<std::wstring> queryMappedImageNtPath(HANDLE process, PVOID address) {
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

bool verifyFileIdentityMatch(HANDLE first, HANDLE second) {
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

bool sameNtPath(const std::wstring& a, const std::wstring& b) {
  if (a.size() != b.size()) return false;
  return CompareStringOrdinal(a.data(), static_cast<int>(a.size()),
                              b.data(), static_cast<int>(b.size()), TRUE) == CSTR_EQUAL;
}

std::string encodeBase64(const unsigned char* data, size_t size) {
  static constexpr char TABLE[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((size + 2) / 3) * 4);
  size_t index = 0;
  while (index + 3 <= size) {
    const uint32_t triple = (static_cast<uint32_t>(data[index]) << 16) |
                            (static_cast<uint32_t>(data[index + 1]) << 8) |
                            static_cast<uint32_t>(data[index + 2]);
    out.push_back(TABLE[(triple >> 18) & 0x3f]);
    out.push_back(TABLE[(triple >> 12) & 0x3f]);
    out.push_back(TABLE[(triple >> 6) & 0x3f]);
    out.push_back(TABLE[triple & 0x3f]);
    index += 3;
  }
  const size_t remaining = size - index;
  if (remaining == 1) {
    const uint32_t value = static_cast<uint32_t>(data[index]) << 16;
    out.push_back(TABLE[(value >> 18) & 0x3f]);
    out.push_back(TABLE[(value >> 12) & 0x3f]);
    out.push_back('=');
    out.push_back('=');
  } else if (remaining == 2) {
    const uint32_t value = (static_cast<uint32_t>(data[index]) << 16) |
                           (static_cast<uint32_t>(data[index + 1]) << 8);
    out.push_back(TABLE[(value >> 18) & 0x3f]);
    out.push_back(TABLE[(value >> 12) & 0x3f]);
    out.push_back(TABLE[(value >> 6) & 0x3f]);
    out.push_back('=');
  }
  return out;
}

std::string formatPath(const std::vector<uint32_t>& path) {
  std::ostringstream out;
  out << '[';
  for (size_t index = 0; index < path.size(); ++index) {
    if (index > 0) out << ", ";
    out << path[index];
  }
  out << ']';
  return out.str();
}

std::string formatHresult(HRESULT hr) {
  std::ostringstream out;
  out << "0x" << std::hex << static_cast<uint32_t>(hr);
  return out.str();
}

std::string controlTypeName(CONTROLTYPEID id) {
  switch (id) {
    case UIA_ButtonControlTypeId: return "Button";
    case UIA_CalendarControlTypeId: return "Calendar";
    case UIA_CheckBoxControlTypeId: return "CheckBox";
    case UIA_ComboBoxControlTypeId: return "ComboBox";
    case UIA_EditControlTypeId: return "Edit";
    case UIA_HyperlinkControlTypeId: return "Hyperlink";
    case UIA_ImageControlTypeId: return "Image";
    case UIA_ListItemControlTypeId: return "ListItem";
    case UIA_ListControlTypeId: return "List";
    case UIA_MenuControlTypeId: return "Menu";
    case UIA_MenuBarControlTypeId: return "MenuBar";
    case UIA_MenuItemControlTypeId: return "MenuItem";
    case UIA_ProgressBarControlTypeId: return "ProgressBar";
    case UIA_RadioButtonControlTypeId: return "RadioButton";
    case UIA_ScrollBarControlTypeId: return "ScrollBar";
    case UIA_SliderControlTypeId: return "Slider";
    case UIA_SpinnerControlTypeId: return "Spinner";
    case UIA_StatusBarControlTypeId: return "StatusBar";
    case UIA_TabControlTypeId: return "Tab";
    case UIA_TabItemControlTypeId: return "TabItem";
    case UIA_TextControlTypeId: return "Text";
    case UIA_ToolBarControlTypeId: return "ToolBar";
    case UIA_ToolTipControlTypeId: return "ToolTip";
    case UIA_TreeControlTypeId: return "Tree";
    case UIA_TreeItemControlTypeId: return "TreeItem";
    case UIA_CustomControlTypeId: return "Custom";
    case UIA_GroupControlTypeId: return "Group";
    case UIA_ThumbControlTypeId: return "Thumb";
    case UIA_DataGridControlTypeId: return "DataGrid";
    case UIA_DataItemControlTypeId: return "DataItem";
    case UIA_DocumentControlTypeId: return "Document";
    case UIA_SplitButtonControlTypeId: return "SplitButton";
    case UIA_WindowControlTypeId: return "Window";
    case UIA_PaneControlTypeId: return "Pane";
    case UIA_HeaderControlTypeId: return "Header";
    case UIA_HeaderItemControlTypeId: return "HeaderItem";
    case UIA_TableControlTypeId: return "Table";
    case UIA_TitleBarControlTypeId: return "TitleBar";
    case UIA_SeparatorControlTypeId: return "Separator";
    case UIA_SemanticZoomControlTypeId: return "SemanticZoom";
    case UIA_AppBarControlTypeId: return "AppBar";
    default: return "ControlType:" + std::to_string(id);
  }
}

ComPtr<IUIAutomation> createAutomation(DWORD timeoutMs) {
  ComPtr<IUIAutomation> automation;
  HRESULT hr = CoCreateInstance(
      CLSID_CUIAutomation8, nullptr, CLSCTX_INPROC_SERVER,
      IID_IUIAutomation, reinterpret_cast<void**>(automation.put()));
  if (FAILED(hr) || !automation) {
    hr = CoCreateInstance(
        CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER,
        IID_IUIAutomation, reinterpret_cast<void**>(automation.put()));
  }
  if (FAILED(hr) || !automation) return {};
  ComPtr<IUIAutomation2> automation2;
  if (SUCCEEDED(automation->QueryInterface(
          IID_IUIAutomation2, reinterpret_cast<void**>(automation2.put()))) &&
      automation2) {
    const DWORD clamped = std::max<DWORD>(500, std::min<DWORD>(timeoutMs, 5000));
    automation2->put_ConnectionTimeout(std::min<DWORD>(clamped, 2000));
    automation2->put_TransactionTimeout(clamped);
  }
  return automation;
}

bool createWicFactory(ComPtr<IWICImagingFactory>& factory) {
  const HRESULT hr = CoCreateInstance(
      CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
      IID_IWICImagingFactory, reinterpret_cast<void**>(factory.put()));
  return SUCCEEDED(hr) && static_cast<bool>(factory);
}

UiOutcome boundaryError(std::string code, std::string message) {
  UiOutcome outcome;
  outcome.ok = false;
  outcome.boundary = BoundaryFailure{std::move(code), std::move(message)};
  return outcome;
}

bool readWindowTitle(HWND hwnd, std::wstring& title, DWORD timeoutMs) {
  std::wstring buffer(1025, L'\0');
  DWORD_PTR written = 0;
  const LRESULT ok = SendMessageTimeoutW(
      hwnd, WM_GETTEXT, static_cast<WPARAM>(buffer.size()),
      reinterpret_cast<LPARAM>(buffer.data()),
      SMTO_ABORTIFHUNG | SMTO_BLOCK, std::min<DWORD>(timeoutMs, 1000), &written);
  if (ok == 0) return false;
  const size_t length = std::min<size_t>(static_cast<size_t>(written), buffer.size() - 1);
  buffer.resize(length);
  title = std::move(buffer);
  return true;
}

std::wstring readWindowClassName(HWND hwnd) {
  std::wstring buffer(256, L'\0');
  const int length = GetClassNameW(hwnd, buffer.data(), static_cast<int>(buffer.size()));
  if (length <= 0) return L"";
  buffer.resize(static_cast<size_t>(length));
  return buffer;
}

bool verifyWindowOwner(HWND hwnd, DWORD expectedPid) {
  if (hwnd == nullptr || !IsWindow(hwnd)) return false;
  if (GetAncestor(hwnd, GA_ROOT) != hwnd) return false;
  DWORD ownerPid = 0;
  const DWORD tid = GetWindowThreadProcessId(hwnd, &ownerPid);
  return tid != 0 && ownerPid == expectedPid;
}

UiOutcome verifyProcessAlive(HANDLE process, const char* exitedCode,
                             const char* exitedMessage) {
  const DWORD wait = WaitForSingleObject(process, 0);
  if (wait == WAIT_TIMEOUT) return UiOutcome{true, std::nullopt, std::nullopt};
  if (wait == WAIT_OBJECT_0) return boundaryError(exitedCode, exitedMessage);
  const DWORD err = GetLastError();
  return boundaryError(
      "process-identity-unavailable",
      "Cannot verify whether the selected process is still running (WaitForSingleObject returned " +
          std::to_string(wait) + ", Win32 " + std::to_string(err) + ")");
}

UiOutcome captureScreenshot(HWND hwnd, UiSnapshot& snapshot,
                            TimePoint deadline) {
  if (isTimedOut(deadline)) {
    return boundaryError("timeout",
                         "Native UI observation reached native_ui_deadline_ms before screenshot capture");
  }
  if (IsIconic(hwnd)) {
    snapshot.gaps.push_back(
        "Selected window is minimized; PrintWindow cannot capture a minimized window");
    snapshot.truncated = true;
    return UiOutcome{true, std::nullopt, std::nullopt};
  }
  // Pre-flight responsiveness check: avoid blocking in PrintWindow on a hung UI thread.
  // The runtime executes this addon inside a Job-Object-owned worker process whose
  // TerminateJobObject cleanup is the hard deadline and cancellation boundary.
  const DWORD probeTimeout = remainingTimeoutMs(deadline, 1000);
  if (probeTimeout == 0) {
    return boundaryError("timeout",
                         "Native UI observation reached native_ui_deadline_ms before screenshot probe");
  }
  DWORD_PTR probeResult = 0;
  if (IsHungAppWindow(hwnd) ||
      SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK,
                          probeTimeout, &probeResult) == 0) {
    return boundaryError(
        "window-hung",
        "Selected window is unresponsive; skipping PrintWindow to preserve deadline and cancellation");
  }
  RECT rc{};
  if (!GetWindowRect(hwnd, &rc)) {
    return boundaryError("window-bounds", "Cannot read selected window bounds");
  }
  const int64_t width = static_cast<int64_t>(rc.right) - static_cast<int64_t>(rc.left);
  const int64_t height = static_cast<int64_t>(rc.bottom) - static_cast<int64_t>(rc.top);
  if (width <= 0 || height <= 0 || width > 100000 || height > 100000) {
    return boundaryError("window-bounds",
                         "Selected window has invalid or oversized geometry");
  }
  if (width * height > 64LL * 1024 * 1024) {
    return boundaryError("window-bounds",
                         "Selected window geometry exceeds screenshot pixel budget");
  }

  HDC screenDc = GetDC(nullptr);
  if (screenDc == nullptr) {
    return boundaryError("capture-failed", "Cannot acquire screen device context");
  }
  struct ScreenDcGuard {
    HDC dc;
    ~ScreenDcGuard() { if (dc != nullptr) ReleaseDC(nullptr, dc); }
  } screenGuard{screenDc};

  HDC memDc = CreateCompatibleDC(screenDc);
  if (memDc == nullptr) {
    return boundaryError("capture-failed", "Cannot create compatible device context");
  }
  struct MemDcGuard {
    HDC dc;
    ~MemDcGuard() { if (dc != nullptr) DeleteDC(dc); }
  } memGuard{memDc};

  BITMAPINFO info{};
  info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  info.bmiHeader.biWidth = static_cast<LONG>(width);
  info.bmiHeader.biHeight = -static_cast<LONG>(height);
  info.bmiHeader.biPlanes = 1;
  info.bmiHeader.biBitCount = 32;
  info.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HBITMAP bitmap = CreateDIBSection(screenDc, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
  if (bitmap == nullptr || bits == nullptr) {
    return boundaryError("capture-failed", "Cannot allocate selected-window screenshot bitmap");
  }
  struct BitmapGuard {
    HBITMAP bmp;
    ~BitmapGuard() { if (bmp != nullptr) DeleteObject(bmp); }
  } bitmapGuard{bitmap};

  if (isTimedOut(deadline)) {
    return boundaryError("timeout",
                         "Native UI observation reached native_ui_deadline_ms before PrintWindow");
  }

  const HGDIOBJ previous = SelectObject(memDc, bitmap);
  BOOL printed = PrintWindow(hwnd, memDc, PW_RENDERFULLCONTENT);
  if (!printed) {
    if (isTimedOut(deadline)) {
      SelectObject(memDc, previous);
      return boundaryError("timeout",
                           "Native UI observation reached native_ui_deadline_ms during PrintWindow");
    }
    printed = PrintWindow(hwnd, memDc, 0);
  }
  SelectObject(memDc, previous);
  if (!printed) {
    return boundaryError("capture-failed", "PrintWindow failed for the selected window");
  }

  if (isTimedOut(deadline)) {
    return boundaryError("timeout",
                         "Native UI observation reached native_ui_deadline_ms after PrintWindow");
  }

  // Off-screen windows often do not paint; report a gap rather than a blank black PNG.
  const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
  const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
  const int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  const int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  const bool intersectsVirtualScreen =
      vw > 0 && vh > 0 &&
      rc.right > vx && rc.left < vx + vw &&
      rc.bottom > vy && rc.top < vy + vh;
  if (!intersectsVirtualScreen) {
    const auto* pixels = static_cast<const uint32_t*>(bits);
    const size_t count = static_cast<size_t>(width) * static_cast<size_t>(height);
    bool anyNonZero = false;
    for (size_t index = 0; index < count; ++index) {
      if ((pixels[index] & 0x00ffffffU) != 0) {
        anyNonZero = true;
        break;
      }
    }
    if (!anyNonZero) {
      snapshot.gaps.push_back(
          "Selected window is off screen and produced an empty PrintWindow capture");
      snapshot.truncated = true;
      return UiOutcome{true, std::nullopt, std::nullopt};
    }
  }

  ComPtr<IWICImagingFactory> wic;
  if (!createWicFactory(wic)) {
    return boundaryError("capture-failed", "Windows Imaging Component is unavailable");
  }
  ComPtr<IWICBitmap> wicBitmap;
  if (FAILED(wic->CreateBitmapFromHBITMAP(bitmap, nullptr, WICBitmapIgnoreAlpha,
                                          wicBitmap.put())) ||
      !wicBitmap) {
    return boundaryError("capture-failed", "Cannot wrap captured bitmap for PNG encoding");
  }

  uint32_t outW = static_cast<uint32_t>(width);
  uint32_t outH = static_cast<uint32_t>(height);
  ComPtr<IWICBitmapSource> source;
  const uint32_t longest = std::max(outW, outH);
  if (longest > MAX_SCREENSHOT_DIMENSION) {
    const double scale = static_cast<double>(MAX_SCREENSHOT_DIMENSION) /
                         static_cast<double>(longest);
    outW = std::max<uint32_t>(1, static_cast<uint32_t>(std::lround(outW * scale)));
    outH = std::max<uint32_t>(1, static_cast<uint32_t>(std::lround(outH * scale)));
    ComPtr<IWICBitmapScaler> scaler;
    if (FAILED(wic->CreateBitmapScaler(scaler.put())) || !scaler ||
        FAILED(scaler->Initialize(wicBitmap.get(), outW, outH,
                                  WICBitmapInterpolationModeFant)) ||
        FAILED(scaler->QueryInterface(IID_IWICBitmapSource,
                                      reinterpret_cast<void**>(source.put())))) {
      return boundaryError("capture-failed", "Failed to scale selected-window screenshot");
    }
  } else {
    if (FAILED(wicBitmap->QueryInterface(IID_IWICBitmapSource,
                                         reinterpret_cast<void**>(source.put())))) {
      return boundaryError("capture-failed", "Failed to read screenshot bitmap source");
    }
  }

  ComPtr<IStream> stream;
  if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, stream.put())) || !stream) {
    return boundaryError("capture-failed", "Failed to create in-memory PNG stream");
  }
  ComPtr<IWICBitmapEncoder> encoder;
  if (FAILED(wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.put())) ||
      !encoder ||
      FAILED(encoder->Initialize(stream.get(), WICBitmapEncoderNoCache))) {
    return boundaryError("capture-failed", "Failed to initialize PNG encoder");
  }
  ComPtr<IWICBitmapFrameEncode> frame;
  if (FAILED(encoder->CreateNewFrame(frame.put(), nullptr)) || !frame ||
      FAILED(frame->Initialize(nullptr)) ||
      FAILED(frame->SetSize(outW, outH))) {
    return boundaryError("capture-failed", "Failed to initialize PNG frame");
  }
  WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat32bppBGRA;
  if (FAILED(frame->SetPixelFormat(&pixelFormat)) ||
      FAILED(frame->WriteSource(source.get(), nullptr)) ||
      FAILED(frame->Commit()) ||
      FAILED(encoder->Commit())) {
    return boundaryError("capture-failed", "Selected-window PNG encoding failed");
  }

  if (isTimedOut(deadline)) {
    return boundaryError("timeout",
                         "Native UI observation reached native_ui_deadline_ms during PNG encoding");
  }

  STATSTG stat{};
  if (FAILED(stream->Stat(&stat, STATFLAG_NONAME)) || stat.cbSize.QuadPart == 0) {
    return boundaryError("capture-failed", "Encoded PNG stream is empty");
  }
  if (stat.cbSize.QuadPart > MAX_SCREENSHOT_PNG_BYTES) {
    return boundaryError("output-budget-exceeded",
                         "Encoded window screenshot exceeds the fixed 64 MiB scenario output budget");
  }
  HGLOBAL memory = nullptr;
  if (FAILED(GetHGlobalFromStream(stream.get(), &memory)) || memory == nullptr) {
    return boundaryError("capture-failed", "Failed to access encoded PNG memory");
  }
  const auto* pngBytes = static_cast<const unsigned char*>(GlobalLock(memory));
  if (pngBytes == nullptr) {
    return boundaryError("capture-failed", "Failed to lock encoded PNG memory");
  }
  struct GlobalUnlockGuard {
    HGLOBAL mem;
    ~GlobalUnlockGuard() { GlobalUnlock(mem); }
  } unlockGuard{memory};

  const size_t pngSize = static_cast<size_t>(stat.cbSize.QuadPart);
  UiScreenshot shot;
  shot.sha256 = sha256Buffer(pngBytes, pngSize);
  shot.base64 = encodeBase64(pngBytes, pngSize);
  shot.width = outW;
  shot.height = outH;
  snapshot.screenshot = std::move(shot);
  return UiOutcome{true, std::nullopt, std::nullopt};
}

UiOutcome performAction(IUIAutomation* automation, IUIAutomationElement* root,
                        const UiActionRequest& action, DWORD expectedPid,
                        TimePoint deadline) {
  auto timedOut = [&]() -> bool { return isTimedOut(deadline); };
  auto timeoutOutcome = []() -> UiOutcome {
    return boundaryError(
        "timeout",
        "Native UI observation reached native_ui_deadline_ms before action");
  };
  if (timedOut()) return timeoutOutcome();

  ComPtr<IUIAutomationTreeWalker> walker;
  const HRESULT walkerHr = automation->get_ControlViewWalker(walker.put());
  if (FAILED(walkerHr) || !walker) {
    return boundaryError("accessibility-unavailable",
                         "Cannot acquire UI Automation control view walker: HRESULT " +
                             formatHresult(walkerHr));
  }

  ComPtr<IUIAutomationElement> current;
  root->AddRef();
  current.reset(root);

  for (uint32_t targetIndex : action.path) {
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationElement> child;
    HRESULT hr = walker->GetFirstChildElement(current.get(), child.put());
    if (FAILED(hr)) {
      return boundaryError("accessibility-unavailable",
                           "Cannot traverse UI Automation children: HRESULT " +
                               formatHresult(hr));
    }
    uint32_t index = 0;
    while (child && index < targetIndex) {
      if (timedOut()) return timeoutOutcome();
      ComPtr<IUIAutomationElement> next;
      hr = walker->GetNextSiblingElement(child.get(), next.put());
      if (FAILED(hr)) {
        return boundaryError("accessibility-unavailable",
                             "Cannot traverse UI Automation siblings: HRESULT " +
                                 formatHresult(hr));
      }
      child = std::move(next);
      ++index;
    }
    if (!child) {
      return boundaryError("element-missing",
                           "Selected accessibility path no longer exists");
    }
    current = std::move(child);
  }

  if (timedOut()) return timeoutOutcome();
  int ownerPid = 0;
  const HRESULT pidHr = current->get_CurrentProcessId(&ownerPid);
  if (FAILED(pidHr)) {
    return boundaryError("accessibility-unavailable",
                         "Cannot identify UI Automation element owner: HRESULT " +
                             formatHresult(pidHr));
  }
  if (ownerPid < 0 || static_cast<DWORD>(ownerPid) != expectedPid) {
    return boundaryError("element-owner-mismatch",
                         "Selected element belongs to another process");
  }

  if (action.kind == "click") {
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationInvokePattern> invoke;
    if (SUCCEEDED(current->GetCurrentPatternAs(
            UIA_InvokePatternId, IID_IUIAutomationInvokePattern,
            reinterpret_cast<void**>(invoke.put()))) &&
        invoke) {
      if (timedOut()) return timeoutOutcome();
      const HRESULT hr = invoke->Invoke();
      if (SUCCEEDED(hr)) return UiOutcome{true, std::nullopt, std::nullopt};
      return boundaryError("action-failed",
                           "UI Automation Invoke failed with HRESULT " + formatHresult(hr));
    }
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationTogglePattern> toggle;
    if (SUCCEEDED(current->GetCurrentPatternAs(
            UIA_TogglePatternId, IID_IUIAutomationTogglePattern,
            reinterpret_cast<void**>(toggle.put()))) &&
        toggle) {
      if (timedOut()) return timeoutOutcome();
      const HRESULT hr = toggle->Toggle();
      if (SUCCEEDED(hr)) return UiOutcome{true, std::nullopt, std::nullopt};
      return boundaryError("action-failed",
                           "UI Automation Toggle failed with HRESULT " + formatHresult(hr));
    }
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationSelectionItemPattern> select;
    if (SUCCEEDED(current->GetCurrentPatternAs(
            UIA_SelectionItemPatternId, IID_IUIAutomationSelectionItemPattern,
            reinterpret_cast<void**>(select.put()))) &&
        select) {
      if (timedOut()) return timeoutOutcome();
      const HRESULT hr = select->Select();
      if (SUCCEEDED(hr)) return UiOutcome{true, std::nullopt, std::nullopt};
      return boundaryError("action-failed",
                           "UI Automation Select failed with HRESULT " + formatHresult(hr));
    }
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationExpandCollapsePattern> expand;
    if (SUCCEEDED(current->GetCurrentPatternAs(
            UIA_ExpandCollapsePatternId, IID_IUIAutomationExpandCollapsePattern,
            reinterpret_cast<void**>(expand.put()))) &&
        expand) {
      ExpandCollapseState state = ExpandCollapseState_Collapsed;
      const HRESULT stateHr = expand->get_CurrentExpandCollapseState(&state);
      if (FAILED(stateHr)) {
        return boundaryError("action-failed",
                             "Cannot read ExpandCollapse state: HRESULT " +
                                 formatHresult(stateHr));
      }
      if (timedOut()) return timeoutOutcome();
      const HRESULT hr = (state == ExpandCollapseState_Expanded)
                             ? expand->Collapse()
                             : expand->Expand();
      if (SUCCEEDED(hr)) return UiOutcome{true, std::nullopt, std::nullopt};
      return boundaryError("action-failed",
                           "UI Automation ExpandCollapse failed with HRESULT " +
                               formatHresult(hr));
    }
    return boundaryError(
        "action-failed",
        "Selected element does not support Invoke, Toggle, SelectionItem or ExpandCollapse UI Automation patterns");
  }

  if (action.kind == "scroll") {
    const bool increment = action.direction == "increment";
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationScrollPattern> scroll;
    if (SUCCEEDED(current->GetCurrentPatternAs(
            UIA_ScrollPatternId, IID_IUIAutomationScrollPattern,
            reinterpret_cast<void**>(scroll.put()))) &&
        scroll) {
      BOOL vertical = FALSE;
      BOOL horizontal = FALSE;
      scroll->get_CurrentVerticallyScrollable(&vertical);
      scroll->get_CurrentHorizontallyScrollable(&horizontal);
      if (vertical || horizontal) {
        const ScrollAmount delta =
            increment ? ScrollAmount_SmallIncrement : ScrollAmount_SmallDecrement;
        if (timedOut()) return timeoutOutcome();
        const HRESULT hr = scroll->Scroll(
            vertical ? ScrollAmount_NoAmount : delta,
            vertical ? delta : ScrollAmount_NoAmount);
        if (SUCCEEDED(hr)) return UiOutcome{true, std::nullopt, std::nullopt};
        return boundaryError("action-failed",
                             "UI Automation Scroll failed with HRESULT " + formatHresult(hr));
      }
    }
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationRangeValuePattern> range;
    if (SUCCEEDED(current->GetCurrentPatternAs(
            UIA_RangeValuePatternId, IID_IUIAutomationRangeValuePattern,
            reinterpret_cast<void**>(range.put()))) &&
        range) {
      BOOL readOnly = FALSE;
      const HRESULT roHr = range->get_CurrentIsReadOnly(&readOnly);
      if (FAILED(roHr)) {
        return boundaryError("action-failed",
                             "Cannot verify RangeValue writability: HRESULT " +
                                 formatHresult(roHr));
      }
      if (readOnly) {
        return boundaryError("action-failed",
                             "Selected RangeValue element is read-only");
      }
      double currentValue = 0, minValue = 0, maxValue = 0, smallChange = 1;
      if (FAILED(range->get_CurrentValue(&currentValue)) ||
          FAILED(range->get_CurrentMinimum(&minValue)) ||
          FAILED(range->get_CurrentMaximum(&maxValue))) {
        return boundaryError("action-failed",
                             "Cannot read RangeValue bounds for scroll action");
      }
      if (FAILED(range->get_CurrentSmallChange(&smallChange)) ||
          !std::isfinite(smallChange) || smallChange <= 0) {
        smallChange = 1.0;
      }
      const double targetValue = std::clamp(
          increment ? currentValue + smallChange : currentValue - smallChange,
          minValue, maxValue);
      if (timedOut()) return timeoutOutcome();
      const HRESULT hr = range->SetValue(targetValue);
      if (SUCCEEDED(hr)) return UiOutcome{true, std::nullopt, std::nullopt};
      return boundaryError("action-failed",
                           "UI Automation RangeValue SetValue failed with HRESULT " +
                               formatHresult(hr));
    }
    return boundaryError(
        "action-failed",
        "Selected element does not support Scroll or writable RangeValue UI Automation patterns");
  }

  if (action.kind == "key-entry") {
    if (timedOut()) return timeoutOutcome();
    ComPtr<IUIAutomationValuePattern> valuePattern;
    if (SUCCEEDED(current->GetCurrentPatternAs(
            UIA_ValuePatternId, IID_IUIAutomationValuePattern,
            reinterpret_cast<void**>(valuePattern.put()))) &&
        valuePattern) {
      BOOL readOnly = FALSE;
      const HRESULT roHr = valuePattern->get_CurrentIsReadOnly(&readOnly);
      if (FAILED(roHr)) {
        return boundaryError("action-failed",
                             "Cannot verify Value writability: HRESULT " +
                                 formatHresult(roHr));
      }
      if (readOnly) {
        return boundaryError("action-failed",
                             "Selected Value element is read-only");
      }
      Bstr bstr(action.text);
      if (bstr.get() == nullptr && !action.text.empty()) {
        return boundaryError("action-failed", "Failed to allocate BSTR for Value.SetValue");
      }
      if (timedOut()) return timeoutOutcome();
      const HRESULT hr = valuePattern->SetValue(bstr.get());
      if (SUCCEEDED(hr)) return UiOutcome{true, std::nullopt, std::nullopt};
      return boundaryError("action-failed",
                           "UI Automation Value.SetValue failed with HRESULT " +
                               formatHresult(hr));
    }
    return boundaryError(
        "action-failed",
        "Selected element does not support UI Automation Value pattern; no global key injection is used");
  }

  return boundaryError(
      "unsupported-action",
      "Only selected-element click, scroll and key-entry are admitted");
}

template <typename PatternT>
bool queryPatternChecked(IUIAutomationElement* element, PATTERNID id, REFIID iid,
                         const char* patternName,
                         const std::vector<uint32_t>& path,
                         ComPtr<PatternT>& out, std::vector<std::string>& gaps,
                         bool& truncated) {
  const HRESULT hr = element->GetCurrentPatternAs(
      id, iid, reinterpret_cast<void**>(out.put()));
  if (SUCCEEDED(hr)) return static_cast<bool>(out);
  if (hr == E_NOINTERFACE) return false;
  gaps.push_back(std::string("UIA ") + patternName + " pattern query failed at path " +
                 formatPath(path) + ": HRESULT " + formatHresult(hr));
  truncated = true;
  return false;
}

void readElementValueAndActions(IUIAutomationElement* element,
                                const std::vector<uint32_t>& path,
                                UiNode& node, std::vector<std::string>& gaps,
                                bool& truncated) {
  ComPtr<IUIAutomationInvokePattern> invoke;
  if (queryPatternChecked(element, UIA_InvokePatternId,
                          IID_IUIAutomationInvokePattern, "Invoke", path, invoke,
                          gaps, truncated)) {
    node.actions.push_back("Invoke");
  }

  ComPtr<IUIAutomationTogglePattern> toggle;
  if (queryPatternChecked(element, UIA_TogglePatternId,
                          IID_IUIAutomationTogglePattern, "Toggle", path, toggle,
                          gaps, truncated)) {
    node.actions.push_back("Toggle");
  }

  ComPtr<IUIAutomationSelectionItemPattern> select;
  if (queryPatternChecked(element, UIA_SelectionItemPatternId,
                          IID_IUIAutomationSelectionItemPattern, "SelectionItem",
                          path, select, gaps, truncated)) {
    node.actions.push_back("Select");
  }

  ComPtr<IUIAutomationExpandCollapsePattern> expand;
  if (queryPatternChecked(element, UIA_ExpandCollapsePatternId,
                          IID_IUIAutomationExpandCollapsePattern, "ExpandCollapse",
                          path, expand, gaps, truncated)) {
    node.actions.push_back("ExpandCollapse");
  }

  ComPtr<IUIAutomationScrollPattern> scroll;
  if (queryPatternChecked(element, UIA_ScrollPatternId,
                          IID_IUIAutomationScrollPattern, "Scroll", path, scroll,
                          gaps, truncated)) {
    node.actions.push_back("Scroll");
  }

  ComPtr<IUIAutomationValuePattern> valuePattern;
  if (queryPatternChecked(element, UIA_ValuePatternId,
                          IID_IUIAutomationValuePattern, "Value", path,
                          valuePattern, gaps, truncated)) {
    BOOL readOnly = TRUE;
    const HRESULT roHr = valuePattern->get_CurrentIsReadOnly(&readOnly);
    if (SUCCEEDED(roHr)) {
      if (!readOnly) node.actions.push_back("SetValue");
    } else {
      gaps.push_back("UIA ValuePattern IsReadOnly read failed at path " +
                     formatPath(path) + ": HRESULT " + formatHresult(roHr));
      truncated = true;
    }
    Bstr rawValue;
    const HRESULT hr = valuePattern->get_CurrentValue(rawValue.put());
    if (SUCCEEDED(hr)) {
      node.valueKind = NodeValueKind::String;
      node.valueString = rawValue.str();
    } else {
      gaps.push_back("UIA ValuePattern read failed at path " + formatPath(path) +
                     ": HRESULT " + formatHresult(hr));
      truncated = true;
    }
  }

  ComPtr<IUIAutomationRangeValuePattern> range;
  if (queryPatternChecked(element, UIA_RangeValuePatternId,
                          IID_IUIAutomationRangeValuePattern, "RangeValue", path,
                          range, gaps, truncated)) {
    BOOL readOnly = TRUE;
    const HRESULT roHr = range->get_CurrentIsReadOnly(&readOnly);
    if (SUCCEEDED(roHr)) {
      if (!readOnly) node.actions.push_back("SetRangeValue");
    } else {
      gaps.push_back("UIA RangeValuePattern IsReadOnly read failed at path " +
                     formatPath(path) + ": HRESULT " + formatHresult(roHr));
      truncated = true;
    }
    if (node.valueKind == NodeValueKind::Null) {
      double numericValue = 0;
      const HRESULT hr = range->get_CurrentValue(&numericValue);
      if (SUCCEEDED(hr)) {
        if (!std::isfinite(numericValue) ||
            (numericValue == 0.0 && std::signbit(numericValue))) {
          gaps.push_back("Non-JSON-representable RangeValue at path " +
                         formatPath(path));
          truncated = true;
        } else {
          node.valueKind = NodeValueKind::Number;
          node.valueNumber = numericValue;
        }
      } else {
        gaps.push_back("UIA RangeValuePattern read failed at path " +
                       formatPath(path) + ": HRESULT " + formatHresult(hr));
        truncated = true;
      }
    }
  }

  if (node.valueKind == NodeValueKind::Null && toggle) {
    ToggleState state = ToggleState_Off;
    const HRESULT hr = toggle->get_CurrentToggleState(&state);
    if (SUCCEEDED(hr)) {
      if (state == ToggleState_On) {
        node.valueKind = NodeValueKind::Bool;
        node.valueBool = true;
      } else if (state == ToggleState_Off) {
        node.valueKind = NodeValueKind::Bool;
        node.valueBool = false;
      } else {
        gaps.push_back("Indeterminate ToggleState at path " + formatPath(path));
        truncated = true;
      }
    } else {
      gaps.push_back("UIA TogglePattern read failed at path " + formatPath(path) +
                     ": HRESULT " + formatHresult(hr));
      truncated = true;
    }
  }
}

size_t estimateNodeBytes(const UiNode& node) {
  size_t total = 192 + node.path.size() * 6;
  if (node.role) total += node.role->size();
  if (node.title) total += node.title->size() * 6;
  if (node.valueKind == NodeValueKind::String) total += node.valueString.size() * 6;
  for (const auto& action : node.actions) total += action.size() + 4;
  if (node.automationId) total += node.automationId->size() * 6;
  if (node.className) total += node.className->size() * 6;
  return total;
}

UiOutcome captureAccessibilityTree(IUIAutomation* automation,
                                   IUIAutomationElement* root,
                                   uint32_t maxNodes, UiSnapshot& snapshot,
                                   TimePoint deadline) {
  ComPtr<IUIAutomationTreeWalker> walker;
  const HRESULT walkerHr = automation->get_ControlViewWalker(walker.put());
  if (FAILED(walkerHr) || !walker) {
    return boundaryError("accessibility-unavailable",
                         "Cannot acquire UI Automation control view walker: HRESULT " +
                             formatHresult(walkerHr));
  }

  struct Pending {
    ComPtr<IUIAutomationElement> element;
    std::vector<uint32_t> path;
  };
  std::vector<Pending> stack;
  root->AddRef();
  ComPtr<IUIAutomationElement> rootCopy;
  rootCopy.reset(root);
  stack.push_back(Pending{std::move(rootCopy), {}});

  size_t outputBytes = 0;
  size_t accountedGaps = snapshot.gaps.size();
  for (const auto& gap : snapshot.gaps) outputBytes += gap.size() + 8;

  while (!stack.empty()) {
    if (isTimedOut(deadline)) {
      snapshot.truncated = true;
      snapshot.gaps.push_back(
          "Accessibility capture reached native_ui_deadline_ms before finishing traversal");
      return boundaryError(
          "timeout",
          "Native UI observation reached native_ui_deadline_ms during accessibility capture");
    }
    if (snapshot.nodes.size() >= maxNodes) {
      snapshot.truncated = true;
      break;
    }

    Pending item = std::move(stack.back());
    stack.pop_back();
    IUIAutomationElement* element = item.element.get();

    UiNode node;
    node.path = item.path;

    CONTROLTYPEID controlType = 0;
    const HRESULT typeHr = element->get_CurrentControlType(&controlType);
    if (SUCCEEDED(typeHr)) {
      node.role = controlTypeName(controlType);
    } else {
      snapshot.gaps.push_back("UIA role unavailable at path " + formatPath(node.path) +
                              ": HRESULT " + formatHresult(typeHr));
      snapshot.truncated = true;
    }

    Bstr name;
    const HRESULT nameHr = element->get_CurrentName(name.put());
    if (SUCCEEDED(nameHr)) {
      std::wstring nameText = name.str();
      if (!nameText.empty()) node.title = std::move(nameText);
    } else {
      snapshot.gaps.push_back("UIA title unavailable at path " + formatPath(node.path) +
                              ": HRESULT " + formatHresult(nameHr));
      snapshot.truncated = true;
    }

    Bstr automationId;
    const HRESULT autoIdHr = element->get_CurrentAutomationId(automationId.put());
    if (SUCCEEDED(autoIdHr)) {
      std::wstring text = automationId.str();
      if (!text.empty()) node.automationId = std::move(text);
    } else {
      snapshot.gaps.push_back("UIA automation_id unavailable at path " +
                              formatPath(node.path) + ": HRESULT " +
                              formatHresult(autoIdHr));
      snapshot.truncated = true;
    }

    Bstr className;
    const HRESULT classHr = element->get_CurrentClassName(className.put());
    if (SUCCEEDED(classHr)) {
      std::wstring text = className.str();
      if (!text.empty()) node.className = std::move(text);
    } else {
      snapshot.gaps.push_back("UIA class_name unavailable at path " +
                              formatPath(node.path) + ": HRESULT " +
                              formatHresult(classHr));
      snapshot.truncated = true;
    }

    UIA_HWND nativeHwndRaw = nullptr;
    const HRESULT hwndHr = element->get_CurrentNativeWindowHandle(&nativeHwndRaw);
    if (SUCCEEDED(hwndHr)) {
      if (nativeHwndRaw != nullptr) {
        HWND nativeHwnd = reinterpret_cast<HWND>(nativeHwndRaw);
        if ((GetWindowLongPtrW(nativeHwnd, GWL_STYLE) & WS_CHILD) != 0) {
          const int ctrlId = GetDlgCtrlID(nativeHwnd);
          if (ctrlId >= 0) node.controlId = ctrlId;
        }
      }
    } else {
      snapshot.gaps.push_back("UIA native handle unavailable at path " +
                              formatPath(node.path) + ": HRESULT " +
                              formatHresult(hwndHr));
      snapshot.truncated = true;
    }

    BOOL enabled = FALSE;
    const HRESULT enabledHr = element->get_CurrentIsEnabled(&enabled);
    if (SUCCEEDED(enabledHr)) {
      node.isEnabled = (enabled != FALSE);
    } else {
      snapshot.gaps.push_back("UIA is_enabled unavailable at path " +
                              formatPath(node.path) + ": HRESULT " +
                              formatHresult(enabledHr));
      snapshot.truncated = true;
    }

    RECT rect{};
    const HRESULT rectHr = element->get_CurrentBoundingRectangle(&rect);
    if (SUCCEEDED(rectHr)) {
      const double w = static_cast<double>(rect.right) - static_cast<double>(rect.left);
      const double h = static_cast<double>(rect.bottom) - static_cast<double>(rect.top);
      if (w >= 0 && h >= 0) {
        node.bounds = NodeBounds{
            static_cast<double>(rect.left),
            static_cast<double>(rect.top),
            w,
            h,
        };
      }
    } else {
      snapshot.gaps.push_back("UIA bounds unavailable at path " +
                              formatPath(node.path) + ": HRESULT " +
                              formatHresult(rectHr));
      snapshot.truncated = true;
    }

    readElementValueAndActions(element, node.path, node, snapshot.gaps,
                               snapshot.truncated);

    // Walk direct children incrementally with ControlViewWalker (identical to
    // performAction), retaining only up to remainingCapacity COM references and
    // bounding sibling counting to the caller-controlled max_nodes allowance.
    std::vector<ComPtr<IUIAutomationElement>> collected;
    const size_t remainingCapacity =
        (snapshot.nodes.size() + 1 + stack.size() < maxNodes)
            ? (maxNodes - snapshot.nodes.size() - 1 - stack.size())
            : 0;
    const bool allowDescend = node.path.size() < MAX_TREE_DEPTH;
    const size_t takeLimit = allowDescend ? remainingCapacity : 0;

    ComPtr<IUIAutomationElement> child;
    const HRESULT firstChildHr =
        walker->GetFirstChildElement(element, child.put());
    if (FAILED(firstChildHr)) {
      snapshot.gaps.push_back("UIA children unavailable at path " +
                              formatPath(node.path) + ": HRESULT " +
                              formatHresult(firstChildHr));
      snapshot.truncated = true;
    } else {
      size_t counted = 0;
      bool countExact = true;
      while (child) {
        if (isTimedOut(deadline)) {
          snapshot.truncated = true;
          snapshot.gaps.push_back(
              "Accessibility capture reached native_ui_deadline_ms while inspecting children at path " +
              formatPath(node.path));
          return boundaryError(
              "timeout",
              "Native UI observation reached native_ui_deadline_ms during accessibility capture");
        }
        if (counted >= maxNodes) {
          countExact = false;
          snapshot.truncated = true;
          snapshot.gaps.push_back(
              "UIA child count at path " + formatPath(node.path) +
              " exceeded the max_nodes sibling inspection allowance (" +
              std::to_string(maxNodes) + "); increase max_nodes to inspect more children");
          break;
        }
        ComPtr<IUIAutomationElement> next;
        const HRESULT nextHr =
            walker->GetNextSiblingElement(child.get(), next.put());
        if (collected.size() < takeLimit) {
          collected.push_back(std::move(child));
        } else {
          child.reset();
        }
        ++counted;
        if (FAILED(nextHr)) {
          countExact = false;
          snapshot.gaps.push_back("UIA sibling " + std::to_string(counted) +
                                  " unavailable at path " + formatPath(node.path) +
                                  ": HRESULT " + formatHresult(nextHr));
          snapshot.truncated = true;
          break;
        }
        child = std::move(next);
      }
      if (countExact) {
        node.childrenCount = static_cast<uint32_t>(counted);
        if (counted > collected.size()) {
          snapshot.truncated = true;
        }
      }
    }

    while (accountedGaps < snapshot.gaps.size()) {
      outputBytes += snapshot.gaps[accountedGaps].size() + 8;
      ++accountedGaps;
    }
    outputBytes += estimateNodeBytes(node);
    if (outputBytes > MAX_SNAPSHOT_BYTES) {
      snapshot.truncated = true;
      snapshot.gaps.push_back(
          "Accessibility capture reached the fixed 64 MiB scenario output budget");
      return boundaryError(
          "output-budget-exceeded",
          "Accessibility capture exceeded the fixed 64 MiB scenario output budget");
    }

    const std::vector<uint32_t> parentPath = node.path;
    snapshot.nodes.push_back(std::move(node));

    for (size_t rev = collected.size(); rev > 0; --rev) {
      const uint32_t childIndex = static_cast<uint32_t>(rev - 1);
      std::vector<uint32_t> childPath = parentPath;
      childPath.push_back(childIndex);
      stack.push_back(Pending{std::move(collected[childIndex]), std::move(childPath)});
    }
  }

  return UiOutcome{true, std::nullopt, std::nullopt};
}

UiOutcome executeObserveOnMta(const UiObserveRequest& req) {
  const TimePoint deadline =
      SteadyClock::now() + std::chrono::milliseconds(req.timeoutMs);

  // 1. Verify target process identity (PID, liveness, launch time).
  Handle process(
      OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE, FALSE, req.pid));
  if (!process.valid()) {
    const DWORD err = GetLastError();
    if (err == ERROR_ACCESS_DENIED) {
      return boundaryError(
          "process-access-denied",
          "Access denied while inspecting the selected PID; elevated or protected processes cannot be observed without matching privileges");
    }
    return boundaryError("pid-not-application",
                         "No accessible running process matches the selected PID");
  }
  {
    UiOutcome alive = verifyProcessAlive(
        process.get(), "pid-not-application", "Selected process has already exited");
    if (!alive.ok) return alive;
  }

  FILETIME creation{}, exitTime{}, kernel{}, user{};
  if (!GetProcessTimes(process.get(), &creation, &exitTime, &kernel, &user)) {
    return boundaryError(
        "process-identity-unavailable",
        "Selected process does not expose a creation time; stable PID reuse checks are unavailable");
  }
  const uint64_t ticks =
      (static_cast<uint64_t>(creation.dwHighDateTime) << 32) |
      static_cast<uint64_t>(creation.dwLowDateTime);
  if (ticks < WINDOWS_TO_UNIX_EPOCH_TICKS) {
    return boundaryError("process-identity-unavailable",
                         "Selected process creation time is outside the Unix epoch");
  }
  const double launchTime =
      static_cast<double>(ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10000000.0;
  if (req.launchTime.has_value() && *req.launchTime != launchTime) {
    return boundaryError("process-replaced", "Selected process was replaced");
  }

  // 2. Pin the caller-selected target file with FILE_SHARE_READ only (denying
  // concurrent writes and renames/deletes while verifying), then prove that
  // the running process's live MEM_IMAGE section (via ProcessImageInformation,
  // MemoryBasicInformation, and MemoryMappedFilenameInformation) is backed by
  // that exact pinned file (matching canonical NT path, volume/file ID, PE
  // section image metadata, and SHA-256 digest).
  const std::wstring normalizedTarget = ordinaryDriveSeparators(req.executable);
  Handle targetFile(CreateFileW(
      normalizedTarget.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
      OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (!targetFile.valid()) {
    return boundaryError(
        "executable-path-unavailable",
        "Active target executable path cannot be pinned read-only for identity verification");
  }
  const auto targetNtPath = queryObjectNtPath(targetFile.get());
  if (!targetNtPath.has_value()) {
    return boundaryError(
        "executable-path-unavailable",
        "Cannot resolve canonical NT object name for active target executable");
  }

  const auto imageInfo = queryProcessImageInfo(process.get());
  if (imageInfo.accessDenied) {
    return boundaryError(
        "process-access-denied",
        "Access denied while querying running process image section metadata");
  }
  if (!imageInfo.value.has_value() || imageInfo.value->TransferAddress == nullptr) {
    return boundaryError(
        "process-identity-unavailable",
        "Cannot query running process image section metadata");
  }
  const auto imageBase =
      queryMappedImageBase(process.get(), imageInfo.value->TransferAddress);
  if (imageBase.accessDenied) {
    return boundaryError(
        "process-access-denied",
        "Access denied while querying running process mapped image section");
  }
  if (!imageBase.value.has_value()) {
    return boundaryError(
        "application-executable-unavailable",
        "Cannot confirm live MEM_IMAGE backing section of the selected process");
  }
  const auto mappedNtPathBefore =
      queryMappedImageNtPath(process.get(), *imageBase.value);
  if (mappedNtPathBefore.accessDenied) {
    return boundaryError(
        "process-access-denied",
        "Access denied while querying live mapped backing file of the selected process");
  }
  if (!mappedNtPathBefore.value.has_value()) {
    return boundaryError(
        "application-executable-unavailable",
        "Cannot query live mapped backing file of the selected process image");
  }
  if (!sameNtPath(*mappedNtPathBefore.value, *targetNtPath)) {
    return boundaryError(
        "target-mismatch",
        "Selected PID mapped executable image " + toUtf8(*mappedNtPathBefore.value) +
            " differs from active target " + toUtf8(*targetNtPath));
  }
  const std::wstring globalRootMappedPath =
      L"\\\\?\\GLOBALROOT" + *mappedNtPathBefore.value;
  Handle mappedFile(CreateFileW(
      globalRootMappedPath.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
      OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (!mappedFile.valid() ||
      !verifyFileIdentityMatch(targetFile.get(), mappedFile.get())) {
    return boundaryError(
        "target-mismatch",
        "Running process mapped backing file identity does not match the pinned active target");
  }

  LARGE_INTEGER fileSize{};
  if (!GetFileSizeEx(targetFile.get(), &fileSize) || fileSize.QuadPart < 0 ||
      static_cast<uint64_t>(fileSize.QuadPart) > MAX_EXECUTABLE_IDENTITY_BYTES) {
    return boundaryError(
        "target-limit",
        "Running executable exceeds the 256 MiB identity-check budget");
  }

  const HashedFileFacts hashed =
      hashPinnedExecutable(targetFile.get(), normalizedTarget, deadline);
  if (hashed.timedOut) {
    return boundaryError(
        "timeout",
        "Native UI observation reached native_ui_deadline_ms during executable identity verification");
  }
  if (hashed.exceededLimit) {
    return boundaryError(
        "target-limit",
        "Running executable exceeds the 256 MiB identity-check budget");
  }
  if (!hashed.pe.has_value() ||
      hashed.pe->machine != imageInfo.value->Machine ||
      hashed.pe->characteristics != imageInfo.value->ImageCharacteristics ||
      hashed.pe->subsystem != imageInfo.value->SubSystemType ||
      hashed.pe->dllCharacteristics != imageInfo.value->DllCharacteristics ||
      hashed.pe->checkSum != imageInfo.value->CheckSum) {
    return boundaryError(
        "target-mismatch",
        "Running process image header metadata differs from active target executable");
  }
  if (hashed.sha256 != req.sha256) {
    return boundaryError("target-mismatch",
                         "Running executable bytes differ from the active target digest");
  }
  const auto mappedNtPathAfter =
      queryMappedImageNtPath(process.get(), *imageBase.value);
  if (mappedNtPathAfter.accessDenied) {
    return boundaryError(
        "process-access-denied",
        "Access denied while re-verifying mapped backing file of the selected process");
  }
  if (!mappedNtPathAfter.value.has_value() ||
      !sameNtPath(*mappedNtPathAfter.value, *targetNtPath)) {
    return boundaryError(
        "target-mismatch",
        "Running process mapped executable changed during identity verification");
  }

  // 3. Verify window handle belongs to this exact PID as a top-level window.
  HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(req.windowId));
  if (!verifyWindowOwner(hwnd, req.pid)) {
    return boundaryError("window-mismatch",
                         "Selected window is absent or belongs to another process");
  }

  // 4. Initialize MTA COM for UI Automation and WIC.
  ComScope com(COINIT_MULTITHREADED);
  if (!com.active) {
    return boundaryError("accessibility-unavailable",
                         "Failed to initialize COM MTA apartment for Windows UI observation");
  }

  ComPtr<IUIAutomation> automation;
  ComPtr<IUIAutomationElement> root;
  if (req.accessibility || req.action.has_value()) {
    // Individual UI Automation COM calls stay capped at 5 s while the overall
    // capture budget honors the full caller-selected native_ui_deadline_ms.
    const DWORD uiaTimeout = remainingTimeoutMs(deadline, 5000);
    if (uiaTimeout == 0) {
      return boundaryError(
          "timeout",
          "Native UI observation reached native_ui_deadline_ms before UI Automation initialization");
    }
    automation = createAutomation(uiaTimeout);
    if (!automation) {
      return boundaryError("accessibility-unavailable",
                           "Windows UI Automation client could not be initialized");
    }
    const HRESULT rootHr = automation->ElementFromHandle(hwnd, root.put());
    if (FAILED(rootHr) || !root) {
      return boundaryError(
          "accessibility-unavailable",
          "Cannot bind UI Automation to the selected window: HRESULT " +
              formatHresult(rootHr));
    }
    int rootPid = 0;
    const HRESULT rootPidHr = root->get_CurrentProcessId(&rootPid);
    if (FAILED(rootPidHr)) {
      return boundaryError("accessibility-unavailable",
                           "Cannot read UI Automation root process ID: HRESULT " +
                               formatHresult(rootPidHr));
    }
    if (rootPid < 0 || static_cast<DWORD>(rootPid) != req.pid) {
      return boundaryError("window-mismatch",
                           "Selected window belongs to another process");
    }
  }

  // 5. Perform optional scenario action (UIA patterns only, no global injection).
  if (req.action.has_value()) {
    UiOutcome actionOutcome =
        performAction(automation.get(), root.get(), *req.action, req.pid, deadline);
    if (!actionOutcome.ok) return actionOutcome;
    UiOutcome aliveAfter = verifyProcessAlive(
        process.get(), "window-mismatch", "Selected window disappeared after action");
    if (!aliveAfter.ok) return aliveAfter;
    if (!verifyWindowOwner(hwnd, req.pid)) {
      return boundaryError("window-mismatch",
                           "Selected window disappeared after action");
    }
  }

  UiSnapshot snapshot;
  snapshot.pid = req.pid;
  snapshot.windowId = req.windowId;
  snapshot.executable = req.executable;
  snapshot.launchTime = launchTime;
  snapshot.windowClassName = readWindowClassName(hwnd);
  const DWORD titleTimeout = remainingTimeoutMs(deadline, 1000);
  if (titleTimeout == 0 || !readWindowTitle(hwnd, snapshot.title, titleTimeout)) {
    snapshot.title = L"";
    snapshot.gaps.push_back("Window title timed out or could not be read");
    snapshot.truncated = true;
  }

  auto failWithPartial = [&](UiOutcome failure) -> UiOutcome {
    snapshot.truncated = true;
    if (failure.boundary.has_value()) {
      const std::string& msg = failure.boundary->message;
      if (snapshot.gaps.empty() || snapshot.gaps.back() != msg) {
        snapshot.gaps.push_back(msg);
      }
    }
    failure.snapshot = std::move(snapshot);
    return failure;
  };

  // 6. Capture accessibility tree if requested.
  if (req.accessibility) {
    UiOutcome treeOutcome = captureAccessibilityTree(
        automation.get(), root.get(), req.maxNodes, snapshot, deadline);
    if (!treeOutcome.ok) return failWithPartial(std::move(treeOutcome));
  } else {
    snapshot.gaps.push_back("Accessibility capture was disabled");
  }

  // 7. Capture selected-window screenshot if requested.
  if (req.screenshot) {
    if (!verifyWindowOwner(hwnd, req.pid)) {
      return failWithPartial(boundaryError(
          "capture-window-missing",
          "Selected window disappeared before capture"));
    }
    UiOutcome shotOutcome = captureScreenshot(hwnd, snapshot, deadline);
    if (!shotOutcome.ok) return failWithPartial(std::move(shotOutcome));
  }

  UiOutcome outcome;
  outcome.ok = true;
  outcome.snapshot = std::move(snapshot);
  return outcome;
}

napi_value getNamed(napi_env env, napi_value obj, const char* key) {
  napi_value value = nullptr;
  check(napi_get_named_property(env, obj, key, &value));
  return value;
}

bool hasDefinedNamed(napi_env env, napi_value obj, const char* key) {
  bool present = false;
  check(napi_has_named_property(env, obj, key, &present));
  if (!present) return false;
  napi_valuetype type = napi_undefined;
  check(napi_typeof(env, getNamed(env, obj, key), &type));
  return type != napi_undefined && type != napi_null;
}

bool booleanValue(napi_env env, napi_value value) {
  bool result = false;
  check(napi_get_value_bool(env, value, &result));
  return result;
}

std::string utf8Value(napi_env env, napi_value value) {
  size_t size = 0;
  check(napi_get_value_string_utf8(env, value, nullptr, 0, &size));
  require(size <= 65536, "Native UI string exceeds limit", L"",
          ERROR_INVALID_PARAMETER);
  std::string out(size + 1, '\0');
  check(napi_get_value_string_utf8(env, value, out.data(), out.size(), &size));
  out.resize(size);
  require(out.find('\0') == std::string::npos, "Native UI string contains NUL", L"",
          ERROR_INVALID_PARAMETER);
  return out;
}

uint64_t positiveInteger(napi_env env, napi_value value, uint64_t maximum) {
  const double raw = numeric(env, value);
  require(std::isfinite(raw) && raw >= 1.0 && raw <= static_cast<double>(maximum) &&
              std::floor(raw) == raw,
          "Native UI integer argument is out of range", L"",
          ERROR_INVALID_PARAMETER);
  return static_cast<uint64_t>(raw);
}

UiObserveRequest parseRequest(napi_env env, napi_value reqObj) {
  UiObserveRequest req;
  req.pid = static_cast<DWORD>(positiveInteger(
      env, getNamed(env, reqObj, "pid"), std::numeric_limits<DWORD>::max()));
  req.windowId = positiveInteger(
      env, getNamed(env, reqObj, "window_id"), 9007199254740991ULL);
  req.executable = wide(env, getNamed(env, reqObj, "executable"));
  req.sha256 = utf8Value(env, getNamed(env, reqObj, "sha256"));
  require(req.sha256.size() == 64, "Invalid target SHA-256 length", L"",
          ERROR_INVALID_PARAMETER);
  if (hasDefinedNamed(env, reqObj, "launch_time")) {
    const double lt = numeric(env, getNamed(env, reqObj, "launch_time"));
    require(std::isfinite(lt), "Invalid launch_time", L"", ERROR_INVALID_PARAMETER);
    req.launchTime = lt;
  }
  req.screenshot = booleanValue(env, getNamed(env, reqObj, "screenshot"));
  req.accessibility = booleanValue(env, getNamed(env, reqObj, "accessibility"));
  req.maxNodes = static_cast<uint32_t>(positiveInteger(
      env, getNamed(env, reqObj, "max_nodes"), 1000000ULL));
  if (hasDefinedNamed(env, reqObj, "timeout_ms")) {
    req.timeoutMs =
        positiveInteger(env, getNamed(env, reqObj, "timeout_ms"), 2147483647ULL);
  }
  if (hasDefinedNamed(env, reqObj, "action")) {
    napi_value actionObj = getNamed(env, reqObj, "action");
    UiActionRequest action;
    action.kind = utf8Value(env, getNamed(env, actionObj, "kind"));
    if (hasDefinedNamed(env, actionObj, "path")) {
      const auto pathValues = array(env, getNamed(env, actionObj, "path"));
      require(pathValues.size() <= MAX_TREE_DEPTH,
              "Action path exceeds maximum depth", L"", ERROR_INVALID_PARAMETER);
      action.path.reserve(pathValues.size());
      for (napi_value entry : pathValues) {
        const double raw = numeric(env, entry);
        require(std::isfinite(raw) && raw >= 0.0 &&
                    raw <= static_cast<double>(std::numeric_limits<uint32_t>::max()) &&
                    std::floor(raw) == raw,
                "Invalid action path index", L"", ERROR_INVALID_PARAMETER);
        action.path.push_back(static_cast<uint32_t>(raw));
      }
    }
    if (hasDefinedNamed(env, actionObj, "direction")) {
      action.direction = utf8Value(env, getNamed(env, actionObj, "direction"));
    }
    if (hasDefinedNamed(env, actionObj, "text")) {
      action.text = wide(env, getNamed(env, actionObj, "text"));
    }
    req.action = std::move(action);
  }
  return req;
}

napi_value serializeSnapshot(napi_env env, const UiSnapshot& snap) {
  napi_value result = object(env);
  napi_value win = object(env);
  set(env, win, "pid", number(env, static_cast<double>(snap.pid)));
  set(env, win, "window_id", number(env, static_cast<double>(snap.windowId)));
  set(env, win, "executable", string(env, snap.executable));
  set(env, win, "launch_time", number(env, snap.launchTime));
  set(env, win, "title", string(env, snap.title));
  if (!snap.windowClassName.empty()) {
    set(env, win, "class_name", string(env, snap.windowClassName));
  }
  set(env, result, "window", win);

  napi_value nodesArray = nullptr;
  check(napi_create_array_with_length(env, snap.nodes.size(), &nodesArray));
  for (size_t i = 0; i < snap.nodes.size(); ++i) {
    const UiNode& node = snap.nodes[i];
    napi_value entry = object(env);

    napi_value pathArr = nullptr;
    check(napi_create_array_with_length(env, node.path.size(), &pathArr));
    for (size_t j = 0; j < node.path.size(); ++j) {
      check(napi_set_element(env, pathArr, static_cast<uint32_t>(j),
                             number(env, static_cast<double>(node.path[j]))));
    }
    set(env, entry, "path", pathArr);
    set(env, entry, "role",
        node.role.has_value() ? string(env, *node.role) : null(env));
    set(env, entry, "title",
        node.title.has_value() ? string(env, *node.title) : null(env));
    switch (node.valueKind) {
      case NodeValueKind::Null:
        set(env, entry, "value", null(env));
        break;
      case NodeValueKind::String:
        set(env, entry, "value", string(env, node.valueString));
        break;
      case NodeValueKind::Number:
        set(env, entry, "value", number(env, node.valueNumber));
        break;
      case NodeValueKind::Bool:
        set(env, entry, "value", boolean(env, node.valueBool));
        break;
    }

    napi_value actionsArr = nullptr;
    check(napi_create_array_with_length(env, node.actions.size(), &actionsArr));
    for (size_t j = 0; j < node.actions.size(); ++j) {
      check(napi_set_element(env, actionsArr, static_cast<uint32_t>(j),
                             string(env, node.actions[j])));
    }
    set(env, entry, "actions", actionsArr);
    set(env, entry, "children_count",
        node.childrenCount.has_value()
            ? number(env, static_cast<double>(*node.childrenCount))
            : null(env));
    set(env, entry, "automation_id",
        node.automationId.has_value() ? string(env, *node.automationId) : null(env));
    set(env, entry, "class_name",
        node.className.has_value() ? string(env, *node.className) : null(env));
    set(env, entry, "control_id",
        node.controlId.has_value()
            ? number(env, static_cast<double>(*node.controlId))
            : null(env));
    set(env, entry, "is_enabled",
        node.isEnabled.has_value() ? boolean(env, *node.isEnabled) : null(env));
    if (node.bounds.has_value()) {
      napi_value b = object(env);
      set(env, b, "x", number(env, node.bounds->x));
      set(env, b, "y", number(env, node.bounds->y));
      set(env, b, "width", number(env, node.bounds->width));
      set(env, b, "height", number(env, node.bounds->height));
      set(env, entry, "bounds", b);
    } else {
      set(env, entry, "bounds", null(env));
    }

    check(napi_set_element(env, nodesArray, static_cast<uint32_t>(i), entry));
  }
  set(env, result, "nodes", nodesArray);
  set(env, result, "truncated", boolean(env, snap.truncated));

  if (snap.screenshot.has_value()) {
    napi_value shot = object(env);
    set(env, shot, "mime_type", string(env, std::string("image/png")));
    set(env, shot, "base64", string(env, snap.screenshot->base64));
    set(env, shot, "sha256", string(env, snap.screenshot->sha256));
    set(env, shot, "width", number(env, static_cast<double>(snap.screenshot->width)));
    set(env, shot, "height", number(env, static_cast<double>(snap.screenshot->height)));
    set(env, result, "screenshot", shot);
  } else {
    set(env, result, "screenshot", null(env));
  }

  napi_value gapsArr = nullptr;
  check(napi_create_array_with_length(env, snap.gaps.size(), &gapsArr));
  for (size_t i = 0; i < snap.gaps.size(); ++i) {
    check(napi_set_element(env, gapsArr, static_cast<uint32_t>(i),
                           string(env, snap.gaps[i])));
  }
  set(env, result, "gaps", gapsArr);
  return result;
}

napi_value serializeOutcome(napi_env env, const UiOutcome& outcome) {
  napi_value root = object(env);
  if (!outcome.ok || !outcome.snapshot.has_value()) {
    const auto& boundary = outcome.boundary.value_or(
        BoundaryFailure{"capture-failed", "Native UI observation failed"});
    set(env, root, "ok", boolean(env, false));
    set(env, root, "code", string(env, boundary.code));
    set(env, root, "message", string(env, boundary.message));
    if (outcome.snapshot.has_value()) {
      set(env, root, "partial", serializeSnapshot(env, *outcome.snapshot));
    }
    return root;
  }

  set(env, root, "ok", boolean(env, true));
  set(env, root, "result", serializeSnapshot(env, *outcome.snapshot));
  return root;
}

struct UiObserveWork {
  napi_env env = nullptr;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
  UiObserveRequest request;
  UiOutcome outcome;
  std::optional<Failure> failure;

  UiObserveWork(napi_env envValue, UiObserveRequest req)
      : env(envValue), request(std::move(req)) {}
};

void executeUiObserve(napi_env, void* pointer) noexcept {
  auto& work = *static_cast<UiObserveWork*>(pointer);
  try {
    UiOutcome result;
    std::optional<Failure> threadFailure;
    // Run inside a fresh MTA thread so COM apartment state is independent of
    // the Node.js event loop and libuv worker pool. Hard cancellation/deadline
    // enforcement is owned by the Job-Object worker process boundary.
    std::thread worker([&]() noexcept {
      try {
        result = executeObserveOnMta(work.request);
      } catch (const Failure& failure) {
        threadFailure = failure;
      } catch (const std::exception& error) {
        threadFailure = Failure(error.what(), L"", ERROR_GEN_FAILURE);
      } catch (...) {
        threadFailure = Failure("Unknown Windows native UI failure", L"", ERROR_GEN_FAILURE);
      }
    });
    worker.join();
    if (threadFailure.has_value()) {
      work.failure = std::move(threadFailure);
    } else {
      work.outcome = std::move(result);
    }
  } catch (const Failure& failure) {
    work.failure = failure;
  } catch (const std::exception& error) {
    work.failure = Failure(error.what(), L"", ERROR_GEN_FAILURE);
  } catch (...) {
    work.failure = Failure("Unknown Windows native UI worker failure", L"", ERROR_GEN_FAILURE);
  }
}

void completeUiObserve(napi_env env, napi_status status, void* pointer) noexcept {
  std::unique_ptr<UiObserveWork> work(static_cast<UiObserveWork*>(pointer));
  if (work->work != nullptr) napi_delete_async_work(env, work->work);
  try {
    if (work->failure.has_value()) throw *work->failure;
    // Preserve any completed outcome or partial snapshot rather than discarding
    // it if libuv reports cancellation at the completion boundary.
    if (work->outcome.ok || work->outcome.snapshot.has_value() ||
        work->outcome.boundary.has_value()) {
      napi_value payload = serializeOutcome(env, work->outcome);
      check(napi_resolve_deferred(env, work->deferred, payload));
      return;
    }
    require(status == napi_ok, "Native UI observation was cancelled", L"",
            ERROR_OPERATION_ABORTED);
    napi_value payload = serializeOutcome(env, work->outcome);
    check(napi_resolve_deferred(env, work->deferred, payload));
  } catch (const Failure& failure) {
    deliverFailure(env, work->deferred, failure);
  } catch (const std::exception& error) {
    deliverFailure(env, work->deferred, Failure(error.what(), L"", ERROR_GEN_FAILURE));
  } catch (...) {
    deliverFailure(env, work->deferred,
                   Failure("Unknown native UI completion failure", L"", ERROR_GEN_FAILURE));
  }
}

}  // namespace

bool probeNativeUi() noexcept {
  try {
    bool ready = false;
    std::thread worker([&]() noexcept {
      ComScope com(COINIT_MULTITHREADED);
      if (!com.active) return;
      ComPtr<IUIAutomation> automation = createAutomation(1000);
      ComPtr<IWICImagingFactory> wic;
      ready = static_cast<bool>(automation) && createWicFactory(wic);
    });
    worker.join();
    return ready;
  } catch (...) {
    return false;
  }
}

napi_value uiCall(napi_env env, const std::wstring& operation,
                  const std::vector<napi_value>& args) {
  // ui_observe is executed strictly inside a Job-Object-owned worker process
  // (scripts/windows-native-ui-worker.mjs) so hung target windows can be
  // stopped by TerminateJobObject without blocking or abandoning host resources.
  if (operation == L"ui_observe") {
    require(args.size() == 1, "ui_observe requires one request object", L"",
            ERROR_INVALID_PARAMETER);
    UiObserveRequest request = parseRequest(env, args[0]);
    auto work = std::make_unique<UiObserveWork>(env, std::move(request));
    napi_value promise = nullptr;
    check(napi_create_promise(env, &work->deferred, &promise));
    const auto label = string(env, std::string("REA Windows native UI observation"));
    try {
      check(napi_create_async_work(env, nullptr, label, executeUiObserve,
                                   completeUiObserve, work.get(), &work->work));
      check(napi_queue_async_work(env, work->work));
    } catch (...) {
      if (work->work != nullptr) napi_delete_async_work(env, work->work);
      throw;
    }
    work.release();
    return promise;
  }
  throw Failure("Unknown native UI operation", L"", ERROR_INVALID_PARAMETER);
}

}  // namespace rea
