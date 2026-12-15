param(
  [ValidateSet('check', 'poll', 'send', 'diagnose-chat')]
  [string]$Action = 'check',
  [string]$ChatName = '',
  [string]$AccountName = '',
  [string]$WindowId = '',
  [string]$SampleChatId = '',
  [string]$TextBase64 = '',
  [string]$ImagesJsonBase64 = '',
  [string]$WatchCsv = '',
  [switch]$LoadLibOnly
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

[ComImport, Guid("ff48dba4-60ef-4201-aa87-54103eef594e")]
public class WxCUIAutomation {}

[ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWxUIA {
  int CompareElements(IntPtr el1, IntPtr el2);
  int CompareRuntimeIds(IntPtr id1, IntPtr id2);
  IWxUIAElement GetRootElement();
  IWxUIAElement ElementFromHandle(IntPtr hwnd);
  void _p4();
  IWxUIAElement GetFocusedElement();
  void _p6(); void _p7(); void _p8(); void _p9(); void _p10(); void _p11(); void _p12(); void _p13(); void _p14(); void _p15(); void _p16(); void _p17();
  IWxUIACondition CreateTrueCondition();
}

[ComImport, Guid("352ffba8-0973-437c-a61f-f64cafd81df9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWxUIACondition {}

[ComImport, Guid("14314595-b4bc-4055-95f2-58f2e42c9855"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWxUIAElementArray {
  int Length { get; }
  IWxUIAElement GetElement(int index);
}

[ComImport, Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWxInvokePattern {
  void Invoke();
}

[ComImport, Guid("a8efa66a-0fda-421a-9194-38021f3578ea"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWxSelectionItemPattern {
  void Select();
}

[ComImport, Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWxValuePattern {
  void SetValue([MarshalAs(UnmanagedType.BStr)] string val);
  string CurrentValue { [return: MarshalAs(UnmanagedType.BStr)] get; }
  int CurrentIsReadOnly { get; }
}

[ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWxUIAElement {
  void SetFocus();
  IntPtr GetRuntimeId();
  IWxUIAElement FindFirst(int scope, IWxUIACondition condition);
  IWxUIAElementArray FindAll(int scope, IWxUIACondition condition);
  void _m4(); void _m5(); void _m6(); void _m7(); void _m8(); void _m9(); void _m10(); void _m11(); void _m12();
  [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPattern(int patternId);
  void _m14(); void _m15(); void _m16();
  int CurrentProcessId { get; }
  int CurrentControlType { get; }
  string CurrentLocalizedControlType { [return: MarshalAs(UnmanagedType.BStr)] get; }
  string CurrentName { [return: MarshalAs(UnmanagedType.BStr)] get; }
  string CurrentAcceleratorKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
  string CurrentAccessKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
  int CurrentHasKeyboardFocus { get; }
  int CurrentIsKeyboardFocusable { get; }
  int CurrentIsEnabled { get; }
  string CurrentAutomationId { [return: MarshalAs(UnmanagedType.BStr)] get; }
  string CurrentClassName { [return: MarshalAs(UnmanagedType.BStr)] get; }
  string CurrentHelpText { [return: MarshalAs(UnmanagedType.BStr)] get; }
  int CurrentCulture { get; }
  int CurrentIsControlElement { get; }
  int CurrentIsContentElement { get; }
  int CurrentIsPassword { get; }
  IntPtr CurrentNativeWindowHandle { get; }
}

public sealed class WxUiaNode {
  private readonly IWxUIAElement _el;
  public WxUiaNode(IWxUIAElement el) { _el = el; }

  public string Name {
    get { try { return _el.CurrentName ?? ""; } catch { return ""; } }
  }

  public string HelpText {
    get { try { return _el.CurrentHelpText ?? ""; } catch { return ""; } }
  }

  public string AutomationId {
    get { try { return _el.CurrentAutomationId ?? ""; } catch { return ""; } }
  }

  public string ClassName {
    get { try { return _el.CurrentClassName ?? ""; } catch { return ""; } }
  }

  public int ControlType {
    get { try { return _el.CurrentControlType; } catch { return 0; } }
  }

  public bool HasKeyboardFocus {
    get { try { return _el.CurrentHasKeyboardFocus != 0; } catch { return false; } }
  }

  public IntPtr NativeHwnd {
    get { try { return _el.CurrentNativeWindowHandle; } catch { return IntPtr.Zero; } }
  }

  public void Focus() {
    try { _el.SetFocus(); } catch {}
  }

  public bool InvokeOrSelect() {
    try {
      var inv = _el.GetCurrentPattern(10000) as IWxInvokePattern;
      if (inv != null) { inv.Invoke(); return true; }
    } catch {}
    try {
      var sel = _el.GetCurrentPattern(10010) as IWxSelectionItemPattern;
      if (sel != null) { sel.Select(); return true; }
    } catch {}
    return false;
  }

  public string TryGetValue() {
    try {
      var vp = _el.GetCurrentPattern(10002) as IWxValuePattern;
      if (vp != null) return vp.CurrentValue;
    } catch {}
    return null;
  }

  public WxUiaNode[] FindAllChildren() {
    WxWin32Native.EnsureUia();
    var res = new List<WxUiaNode>();
    var arr = _el.FindAll(WxWin32Native.ScopeChildren, WxWin32Native.TrueCond);
    if (arr != null) {
      for (int i = 0; i < arr.Length; i++) {
        var child = arr.GetElement(i);
        if (child != null) res.Add(new WxUiaNode(child));
      }
    }
    return res.ToArray();
  }

  public WxUiaNode[] FindByType(int scope, int ct) {
    WxWin32Native.EnsureUia();
    var res = new List<WxUiaNode>();
    var arr = _el.FindAll(scope, WxWin32Native.TrueCond);
    if (arr != null) {
      for (int i = 0; i < arr.Length; i++) {
        var child = arr.GetElement(i);
        if (child != null) {
          try {
            if (child.CurrentControlType == ct) res.Add(new WxUiaNode(child));
          } catch {}
        }
      }
    }
    return res.ToArray();
  }
}

public static class WxWin32Native {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();

  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  public static bool ForceForeground(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    if (GetForegroundWindow() == hWnd) return true;
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    // 发送虚拟 ALT 键解除 Windows 后台进程抢焦点限制
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    IntPtr fg = GetForegroundWindow();
    uint curTid = GetCurrentThreadId();
    uint fgPid = 0;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint tgtPid = 0;
    uint tgtTid = GetWindowThreadProcessId(hWnd, out tgtPid);
    bool a1 = false, a2 = false;
    try {
      if (fgTid != 0 && fgTid != curTid) a1 = AttachThreadInput(curTid, fgTid, true);
      if (tgtTid != 0 && tgtTid != curTid) a2 = AttachThreadInput(curTid, tgtTid, true);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (a2) AttachThreadInput(curTid, tgtTid, false);
      if (a1) AttachThreadInput(curTid, fgTid, false);
    }
    return GetForegroundWindow() == hWnd;
  }

  public const uint WM_CHAR = 0x0102;
  public const uint WM_KEYDOWN = 0x0100;
  public const uint WM_KEYUP = 0x0101;
  public const int VK_RETURN = 0x0D;

  public const int ScopeChildren = 2;
  public const int ScopeDescendants = 4;
  public const int CtButton = 50000;
  public const int CtEdit = 50004;
  public const int CtImage = 50006;
  public const int CtListItem = 50007;
  public const int CtList = 50008;
  public const int CtText = 50020;
  public const int CtDocument = 50030;
  public const int CtPane = 50033;

  private static IWxUIA _uia;
  public static IWxUIACondition TrueCond;

  public static void EnsureUia() {
    if (_uia == null) {
      _uia = (IWxUIA)new WxCUIAutomation();
      TrueCond = _uia.CreateTrueCondition();
    }
  }

  public static WxUiaNode FromHandle(IntPtr hwnd) {
    EnsureUia();
    var el = _uia.ElementFromHandle(hwnd);
    return el != null ? new WxUiaNode(el) : null;
  }

  public static WxUiaNode GetFocusedElement() {
    EnsureUia();
    try {
      var el = _uia.GetFocusedElement();
      return el != null ? new WxUiaNode(el) : null;
    } catch {
      return null;
    }
  }

  public static List<Tuple<IntPtr, string, string, uint>> ListVisibleWindows() {
    var list = new List<Tuple<IntPtr, string, string, uint>>();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
      var sbTitle = new StringBuilder(512);
      GetWindowText(hWnd, sbTitle, sbTitle.Capacity);
      var title = sbTitle.ToString().Trim();
      if (string.IsNullOrEmpty(title)) return true;
      var sbCls = new StringBuilder(256);
      GetClassName(hWnd, sbCls, sbCls.Capacity);
      uint pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      list.Add(Tuple.Create(hWnd, title, sbCls.ToString().Trim(), pid));
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@

function Find-WeChatProcess {
  $p3 = Get-Process -Name 'WeChat' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p3) { return @{ running = $true; name = 'WeChat.exe (3.9)'; pid = $p3.Id; is4x = $false } }
  $p4 = Get-Process -Name 'Weixin' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p4) { return @{ running = $true; name = 'Weixin.exe (4.x)'; pid = $p4.Id; is4x = $true } }
  return @{ running = $false; name = ''; pid = 0; is4x = $false }
}

function Get-WeChatPidSet {
  # 严格仅绑定 WeChat.exe (3.9)，避免同时打开微信 4.x (Weixin.exe) 时互相干扰
  $wxPids = New-Object System.Collections.Generic.HashSet[uint32]
  foreach ($p in (Get-Process -Name 'WeChat' -ErrorAction SilentlyContinue)) {
    [void]$wxPids.Add([uint32]$p.Id)
  }
  return ,$wxPids
}

function Get-MainWindowHandles {
  $wxPids = Get-WeChatPidSet
  if ($wxPids.Count -eq 0) { return @() }
  $out = New-Object System.Collections.ArrayList
  foreach ($w in [WxWin32Native]::ListVisibleWindows()) {
    $winPid = [uint32]$w.Item4
    if (-not $wxPids.Contains($winPid)) { continue }
    $title = $w.Item2
    $cls = $w.Item3
    if ($cls -eq 'WeChatMainWndForPC' -or $title -in @('微信', 'WeChat')) {
      [void]$out.Add($w)
    }
  }
  return $out.ToArray()
}

function Get-DetachedChatWindows {
  $wxPids = Get-WeChatPidSet
  if ($wxPids.Count -eq 0) { return @() }
  $out = New-Object System.Collections.ArrayList
  foreach ($w in [WxWin32Native]::ListVisibleWindows()) {
    $winPid = [uint32]$w.Item4
    if (-not $wxPids.Contains($winPid)) { continue }
    $title = $w.Item2
    $cls = $w.Item3
    if ($title -eq '微信' -or $title -eq 'WeChat') { continue }
    if ($cls -eq 'ChatWnd') {
      [void]$out.Add($w)
    }
  }
  return $out.ToArray()
}

function Test-IsTimestampText([string]$s) {
  if (-not $s) { return $true }
  if ($s -match '^\d{1,2}:\d{2}(:\d{2})?(\s*(AM|PM|am|pm|上午|下午|晚上|凌晨|中午))?$') { return $true }
  if ($s -match '^(AM|PM|am|pm|上午|下午|晚上|凌晨|中午|昨天|前天|星期.|周.)\s*\d{1,2}:\d{2}(\s*(AM|PM|am|pm))?$') { return $true }
  if ($s -match '^(昨天|前天|星期.|周.)$') { return $true }
  if ($s -match '^\d{2,4}[/-]\d{1,2}[/-]\d{1,2}$') { return $true }
  if ($s -match '^[\d]{1,2}月[\d]{1,2}日$') { return $true }
  return $false
}

function Test-SafeAttachmentSegment([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
  $s = $Value.Trim()
  if ($s -eq '.' -or $s -eq '..') { return $false }
  if ($s.Contains('/') -or $s.Contains('\') -or $s.IndexOf([char]0) -ge 0) { return $false }
  return $true
}

function Test-SafeAttachmentFileName([string]$FileName, [string[]]$AllowedExtensions = @('.dat')) {
  if (-not (Test-SafeAttachmentSegment $FileName)) { return $false }
  $s = $FileName.Trim()
  if ($s.Contains('..')) { return $false }
  foreach ($ext in $AllowedExtensions) {
    if ($s.ToLowerInvariant().EndsWith($ext.ToLowerInvariant()) -and $s.Length -gt $ext.Length) {
      return $true
    }
  }
  return $false
}

function Test-WeChatChatId([string]$ChatId) {
  if (-not (Test-SafeAttachmentSegment $ChatId)) { return $false }
  $s = $ChatId.Trim()
  if ($s -match '^wxid_[A-Za-z0-9_-]{3,64}$') { return $true }
  if ($s -match '^[0-9]{4,24}@chatroom$') { return $true }
  if ($s -match '^gh_[A-Za-z0-9_-]{4,64}$') { return $true }
  return $false
}

function Get-MsgAttachHash([string]$ChatId) {
  $cleanChat = ($ChatId + '').Trim()
  if (-not (Test-WeChatChatId $cleanChat)) { return '' }
  $md5 = [System.Security.Cryptography.MD5]::Create()
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($cleanChat)
    $hashBytes = $md5.ComputeHash($bytes)
    return ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
  } finally {
    $md5.Dispose()
  }
}

function Get-NodeChatId($Node) {
  if ($null -eq $Node) { return '' }
  $rawVals = New-Object System.Collections.Generic.List[string]
  foreach ($v in @($Node.AutomationId, $Node.HelpText)) {
    $s = ($v + '').Trim()
    if ($s) { $rawVals.Add($s) }
  }
  try {
    foreach ($ct in @([WxWin32Native]::CtListItem, [WxWin32Native]::CtText, [WxWin32Native]::CtImage)) {
      foreach ($child in @($Node.FindByType([WxWin32Native]::ScopeDescendants, $ct))) {
        foreach ($v in @($child.AutomationId, $child.HelpText)) {
          $s = ($v + '').Trim()
          if ($s) { $rawVals.Add($s) }
        }
      }
    }
  } catch {}
  foreach ($cand in $rawVals) {
    if ($cand.Contains('/') -or $cand.Contains('\') -or $cand.Contains('..') -or $cand.IndexOf([char]0) -ge 0) {
      continue
    }
    if (Test-WeChatChatId $cand) { return $cand }
    if ($cand -match '(?:^|[\s:：=])((?:wxid_[A-Za-z0-9_-]{3,64}|[0-9]{4,24}@chatroom|gh_[A-Za-z0-9_-]{4,64}))(?:$|[\s,;])') {
      $token = $Matches[1].Trim()
      if (Test-WeChatChatId $token) { return $token }
    }
  }
  return ''
}

function Get-NodeAttachFileName($Node) {
  if ($null -eq $Node) { return '' }
  $candidates = New-Object System.Collections.Generic.List[string]
  $collectNode = {
    param($el)
    if ($null -eq $el) { return }
    foreach ($rawVal in @($el.Name, $el.HelpText, $el.AutomationId)) {
      $v = ($rawVal + '').Trim()
      if ($v) { $candidates.Add($v) }
    }
  }
  & $collectNode $Node
  try {
    foreach ($ct in @([WxWin32Native]::CtImage, [WxWin32Native]::CtText, [WxWin32Native]::CtButton)) {
      foreach ($child in @($Node.FindByType([WxWin32Native]::ScopeDescendants, $ct))) {
        & $collectNode $child
      }
    }
  } catch {}
  foreach ($cand in $candidates) {
    if ($cand.Contains('/') -or $cand.Contains('\') -or $cand.Contains('..') -or $cand.IndexOf([char]0) -ge 0) {
      continue
    }
    if ($cand -match '(?:^|[\s:：])([A-Za-z0-9._-]+\.dat)(?:$|[\s])') {
      $token = $Matches[1]
      if (Test-SafeAttachmentFileName -FileName $token -AllowedExtensions @('.dat')) {
        return $token
      }
    }
  }
  return ''
}

function Build-IncomingImageMeta(
  [bool]$IsImageLike,
  [string]$AccountId,
  [string]$ChatId = '',
  [string]$RawFileName = ''
) {
  $cleanAcc = ($AccountId + '').Trim()
  $cleanChat = ($ChatId + '').Trim()
  if (-not $IsImageLike -or -not (Test-SafeAttachmentSegment $cleanAcc) -or -not (Test-WeChatChatId $cleanChat)) {
    return @{
      isImageMessage = $false
      attachmentAccountId = ''
      attachmentChatHash = ''
      attachmentFileName = ''
    }
  }
  $chatHash = Get-MsgAttachHash -ChatId $cleanChat
  if (-not ($chatHash -match '^[0-9a-f]{32}$')) {
    return @{
      isImageMessage = $false
      attachmentAccountId = ''
      attachmentChatHash = ''
      attachmentFileName = ''
    }
  }
  $rawFile = ($RawFileName + '').Trim()
  $safeFile = if ($rawFile -and (Test-SafeAttachmentFileName -FileName $rawFile -AllowedExtensions @('.dat'))) { $rawFile } else { '' }
  return @{
    isImageMessage = $true
    attachmentAccountId = $cleanAcc
    attachmentChatHash = $chatHash
    attachmentFileName = $safeFile
  }
}

function Mask-WeChatDiagId([string]$RawId = '') {
  $s = ($RawId + '').Trim()
  if (-not $s) { return '' }
  if ($s -match '^([0-9]{4,24})(@chatroom)$') {
    $digits = $Matches[1]
    if ($digits.Length -le 4) { return '***@chatroom' }
    return ($digits.Substring(0, 2) + '***' + $digits.Substring($digits.Length - 2) + '@chatroom')
  }
  if ($s -match '^(wxid_|gh_)(.+)$') {
    $prefix = $Matches[1]
    $rest = $Matches[2]
    if ($rest.Length -le 4) { return ($prefix + '***') }
    return ($prefix + $rest.Substring(0, 2) + '***' + $rest.Substring($rest.Length - 2))
  }
  if ($s.Length -le 4) { return '***' }
  return ($s.Substring(0, 2) + '***' + $s.Substring($s.Length - 2))
}

function Build-DiagnoseChatOutput(
  [string]$ChatId = '',
  [string]$AccountId = ''
) {
  $cleanChat = ($ChatId + '').Trim()
  $cleanAcc = ($AccountId + '').Trim()
  $isValidChat = Test-WeChatChatId $cleanChat
  $expectedDir = if ($isValidChat) { Get-MsgAttachHash -ChatId $cleanChat } else { '' }
  $validHash = ($expectedDir -match '^[0-9a-f]{32}$')
  $okChat = [bool]($isValidChat -and $validHash)
  return @{
    ok = $true
    wechatSupportedVersions = 'PC WeChat 3.7.x ~ 3.9.x (3.9 preferred; 4.x unsupported)'
    rule = 'MsgAttach\<MD5(wxid or chatroom_id)>'
    ruleBasis = 'PC WeChat 3.7~3.9 MsgAttach subdirs equal lowercase 32-hex MD5 of UTF-8 wxid_xxx / <id>@chatroom / gh_xxx.'
    validChatId = $okChat
    maskedChatId = if ($cleanChat) { Mask-WeChatDiagId -RawId $cleanChat } else { '' }
    maskedAccountId = if ($cleanAcc -and (Test-SafeAttachmentSegment $cleanAcc)) { Mask-WeChatDiagId -RawId $cleanAcc } else { '' }
    expectedMsgAttachDir = if ($okChat) { $expectedDir } else { '' }
    fallbackMode = if ($okChat) { 'msgattach-exact' } else { 'text-placeholder' }
    privacyNotice = 'Sanitized output only: no chat content, credentials, image bytes, plaintext chatId, or WeChat Files scan.'
    manualVerifySteps = @(
      '1. In PC WeChat 3.9, open your test chat and send/receive a test image.',
      '2. Inspect FileStorage\MsgAttach\<32-hex-hash>\Image\YYYY-MM\ locally on disk.',
      '3. Run win-uia.ps1 -Action diagnose-chat -SampleChatId "<test_id>" and compare expectedMsgAttachDir.',
      '4. When validChatId=false, bridge degrades image messages to [图片] without cross-chat scanning.'
    )
  }
}

function Get-WxForegroundHwnd($Ops = $null) {
  if ($Ops -and $Ops.GetForegroundWindow) { return [IntPtr](& $Ops.GetForegroundWindow) }
  return [WxWin32Native]::GetForegroundWindow()
}

function Invoke-WxForceForeground([IntPtr]$hwnd, $Ops = $null) {
  if ($Ops -and $Ops.ForceForeground) { return [bool](& $Ops.ForceForeground $hwnd) }
  return [WxWin32Native]::ForceForeground($hwnd)
}

function Get-WxWindowText([IntPtr]$hwnd, $Ops = $null) {
  if ($Ops -and $Ops.GetWindowText) { return ((& $Ops.GetWindowText $hwnd) + '').Trim() }
  $sbTitle = New-Object System.Text.StringBuilder 512
  [void][WxWin32Native]::GetWindowText($hwnd, $sbTitle, $sbTitle.Capacity)
  return $sbTitle.ToString().Trim()
}

function Get-WxFocusedElement($Ops = $null) {
  if ($Ops -and $Ops.GetFocusedElement) { return (& $Ops.GetFocusedElement) }
  return [WxWin32Native]::GetFocusedElement()
}

function Set-WxClipboardText([string]$txt, $Ops = $null) {
  if ($Ops -and $Ops.SetClipboardText) { & $Ops.SetClipboardText $txt; return }
  [System.Windows.Forms.Clipboard]::SetText($txt)
}

function Set-WxClipboardFiles([string[]]$paths, $Ops = $null) {
  $fullPaths = @($paths | ForEach-Object { [System.IO.Path]::GetFullPath($_) })
  if ($Ops -and $Ops.SetClipboardFiles) { & $Ops.SetClipboardFiles $fullPaths; return }
  $drop = New-Object System.Collections.Specialized.StringCollection
  foreach ($imgPath in $fullPaths) { [void]$drop.Add($imgPath) }
  [System.Windows.Forms.Clipboard]::SetFileDropList($drop)
}

function Invoke-WxSendKeys([string]$keys, $Ops = $null) {
  if ($Ops -and $Ops.SendKeys) { & $Ops.SendKeys $keys; return }
  [System.Windows.Forms.SendKeys]::SendWait($keys)
}

function Invoke-WxNativeCtrlV($Ops = $null) {
  if ($Ops -and $Ops.NativeCtrlV) { & $Ops.NativeCtrlV; return }
  # 释放 ForceForeground 或用户输入法可能残留的 Alt/Shift 修饰键，用 Win32 keybd_event 原生触发 Ctrl+V
  [WxWin32Native]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  [WxWin32Native]::keybd_event(0x10, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 20
  [WxWin32Native]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
  [WxWin32Native]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 20
  [WxWin32Native]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)
  [WxWin32Native]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
}

function Invoke-WxNativeEnter($Ops = $null) {
  if ($Ops -and $Ops.NativeEnter) { & $Ops.NativeEnter; return }
  if ($Ops -and $Ops.SendKeys) { & $Ops.SendKeys '{ENTER}'; return }
  # 释放可能残留的 Ctrl/Alt/Shift 修饰键（防止误变成 Ctrl+Enter 换行），原生触发 VK_RETURN (0x0D)
  [WxWin32Native]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
  [WxWin32Native]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  [WxWin32Native]::keybd_event(0x10, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 15
  [WxWin32Native]::keybd_event(0x0D, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 15
  [WxWin32Native]::keybd_event(0x0D, 0, 2, [UIntPtr]::Zero)
}

function Invoke-WxSleep([int]$ms, $Ops = $null) {
  if ($Ops -and $Ops.SleepMs) { & $Ops.SleepMs $ms; return }
  if ($ms -gt 0) { Start-Sleep -Milliseconds $ms }
}

function Assert-TargetContext([IntPtr]$expectHwnd, $editEl, [string]$expectChat, [bool]$isDetached, [switch]$RequireFocused, $Ops = $null) {
  if ((Get-WxForegroundHwnd -Ops $Ops) -ne $expectHwnd) {
    throw '发送前/发送中前台窗口已变更，已中止发送以防误发到其他窗口或账号'
  }
  if ($isDetached) {
    $winTitle = Get-WxWindowText -hwnd $expectHwnd -Ops $Ops
    if ($winTitle -ne $expectChat) {
      throw "独立聊天窗口标题已变更（非 $expectChat），已中止发送"
    }
  }
  if ($null -eq $editEl) {
    throw "未定位到目标输入框：$expectChat"
  }
  $actualEditName = ($editEl.Name + '').Trim()
  if ($actualEditName -eq '搜索' -or $actualEditName -ne $expectChat) {
    throw "目标输入框会话已切换（实际='$actualEditName'，期望='$expectChat'），已中止发送"
  }
  if ($RequireFocused) {
    $focused = if ($Ops -and $Ops.GetFocusedElement) { Get-WxFocusedElement -Ops $Ops } else { [WxWin32Native]::GetFocusedElement() }
    if ($null -eq $focused) {
      throw "无法确认当前键盘焦点控件，已中止发送以防误发: $expectChat"
    }
    $focusedName = ($focused.Name + '').Trim()
    if ($focused.ControlType -ne [WxWin32Native]::CtEdit -or $focusedName -eq '搜索' -or $focusedName -ne $expectChat -or -not $editEl.HasKeyboardFocus) {
      throw "键盘焦点已偏离目标输入框（焦点='$focusedName', ct=$($focused.ControlType), hasFocus=$($editEl.HasKeyboardFocus)），已中止发送: $expectChat"
    }
  }
}

function Read-WxAttachPreview($winEl, $editEl, $Ops = $null) {
  if ($Ops -and $Ops.ReadAttachmentPreview) {
    return (& $Ops.ReadAttachmentPreview $winEl $editEl)
  }
  $previewFiles = New-Object System.Collections.Generic.List[string]
  $seenFiles = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)
  $acc = @{
    hasPreviewControl = $false
    attachmentCount = $null
  }
  $imgExts = @('.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.dat')
  $tryExtractPreviewName = {
    param([string]$rawText)
    $s = ($rawText + '').Trim()
    if (-not $s) { return }
    if ($s -match '^\s*(\d+)\s*(?:个文件|张图片|个附件)\s*$') {
      $acc.attachmentCount = [int]$Matches[1]
    }
    if ($s.Contains('/') -or $s.Contains('\') -or $s.Contains('..') -or $s.IndexOf([char]0) -ge 0) {
      return
    }
    foreach ($m in ([regex]::Matches($s, '([A-Za-z0-9\u4e00-\u9fa5._-]+\.(?:png|jpg|jpeg|gif|webp|bmp|dat))', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase))) {
      $cand = $m.Groups[1].Value.Trim()
      if ((Test-SafeAttachmentFileName -FileName $cand -AllowedExtensions $imgExts) -and $seenFiles.Add($cand)) {
        $previewFiles.Add($cand)
      }
    }
  }
  $isExcludedHistoryOrSessionNode = {
    param($node)
    if ($null -eq $node) { return $true }
    $ct = $node.ControlType
    if ($ct -eq [WxWin32Native]::CtList -or $ct -eq [WxWin32Native]::CtPane) {
      $nm = ($node.Name + '').Trim()
      if ($nm -eq '消息' -or $nm -eq '会话') { return $true }
    }
    return $false
  }
  $getDirectChildren = {
    param($node)
    if ($null -eq $node) { return @() }
    try {
      if ($node.PSObject.Methods['FindAllChildren']) {
        return @($node.FindAllChildren() | Where-Object { $null -ne $_ })
      }
      $combined = New-Object System.Collections.ArrayList
      foreach ($childCt in @([WxWin32Native]::CtPane, [WxWin32Native]::CtList, [WxWin32Native]::CtImage, [WxWin32Native]::CtListItem, [WxWin32Native]::CtButton, [WxWin32Native]::CtText, [WxWin32Native]::CtDocument, [WxWin32Native]::CtEdit)) {
        foreach ($c in @($node.FindByType([WxWin32Native]::ScopeChildren, $childCt))) {
          if ($null -ne $c) { [void]$combined.Add($c) }
        }
      }
      return $combined.ToArray()
    } catch {
      return @()
    }
  }
  $scanSubtree = {
    param($node, [int]$depth = 0)
    if ($null -eq $node -or $depth -gt 10) { return }
    if (& $isExcludedHistoryOrSessionNode $node) { return }
    $ct = $node.ControlType
    $nm = ($node.Name + '').Trim()
    $ht = ($node.HelpText + '').Trim()
    $aid = ($node.AutomationId + '').Trim()
    if ($nm -match '^发送\((\d+)\)$') {
      $acc.hasPreviewControl = $true
      $acc.attachmentCount = [int]$Matches[1]
    } elseif ($nm -match '图片预览|附件预览|附件栏|待发送|已选择\s*\d+\s*张' -or $ht -match '图片预览|附件预览|附件栏|待发送') {
      $acc.hasPreviewControl = $true
    } elseif ($ct -in @([WxWin32Native]::CtImage, [WxWin32Native]::CtListItem, [WxWin32Native]::CtButton, [WxWin32Native]::CtText, [WxWin32Native]::CtDocument)) {
      if ($ct -eq [WxWin32Native]::CtImage -or $nm -match '图片|附件|预览|发送\(' -or $ht -match '图片|附件|预览') {
        $acc.hasPreviewControl = $true
      }
    }
    if ($depth -gt 0 -or $ct -eq [WxWin32Native]::CtEdit) {
      & $tryExtractPreviewName $nm
      & $tryExtractPreviewName $ht
      & $tryExtractPreviewName $aid
    }
    if ($depth -lt 10) {
      foreach ($child in @(& $getDirectChildren $node)) {
        & $scanSubtree $child ($depth + 1)
      }
    }
  }
  & $scanSubtree $editEl 0
  if ($winEl) {
    & $scanSubtree $winEl 0
  }
  if ($null -eq $acc.attachmentCount -and $previewFiles.Count -gt 0) {
    $acc.attachmentCount = $previewFiles.Count
  }
  return @{
    hasPreviewControl = [bool]($acc.hasPreviewControl -or $previewFiles.Count -gt 0)
    previewFileNames = [string[]]$previewFiles.ToArray()
    attachmentCount = $acc.attachmentCount
  }
}

function Test-WxAttachReady($winEl, $editEl, [string[]]$ExpectedImages, $Ops = $null) {
  if (-not $ExpectedImages -or $ExpectedImages.Count -eq 0) {
    return @{ ok = $false; reason = '期望发送的图片列表为空' }
  }
  $draftVal = $editEl.TryGetValue()
  if ($null -eq $draftVal) {
    return @{ ok = $false; reason = '粘贴后无法读取输入框状态' }
  }
  $expectedNames = @($ExpectedImages | ForEach-Object { [System.IO.Path]::GetFileName($_) } | Where-Object { $_ })
  $expectedSet = New-Object System.Collections.Generic.List[string]
  $seenExp = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($en in $expectedNames) {
    if ($seenExp.Add($en)) { $expectedSet.Add($en.ToLowerInvariant()) }
  }
  $expectedSorted = @($expectedSet | Sort-Object)

  $strippedDraft = ($draftVal -replace '[\s\uFFFC]', '').Trim()
  $draftIsAttachmentMarker = (-not $strippedDraft) -or ($strippedDraft -match '^(\[图片\])+$')
  if (-not $draftIsAttachmentMarker) {
    $draftTokens = @($draftVal -split '[\r\n]+' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $allMatchFile = ($draftTokens.Count -gt 0)
    foreach ($dt in $draftTokens) {
      if (-not $seenExp.Contains([System.IO.Path]::GetFileName($dt))) {
        $allMatchFile = $false
        break
      }
    }
    if (-not $allMatchFile) {
      return @{ ok = $false; reason = "粘贴图片后输入框存在非预期文本内容: '$draftVal'" }
    }
  }

  $previewState = Read-WxAttachPreview -winEl $winEl -editEl $editEl -Ops $Ops
  if ($null -eq $previewState) {
    return @{ ok = $false; reason = 'UIA 无法读取附件预览状态' }
  }
  $hasPreviewControl = [bool]$previewState.hasPreviewControl
  $rawFiles = @($previewState.previewFileNames | Where-Object { $_ })
  $hasCount = ($null -ne $previewState.attachmentCount -and "$($previewState.attachmentCount)".Trim() -ne '')
  $attCount = if ($hasCount) { [int]$previewState.attachmentCount } else { $null }

  if (-not $hasPreviewControl -and $rawFiles.Count -eq 0 -and -not $hasCount) {
    $hasDirectUiPlaceholder = ($draftVal -match '[\uFFFC]') -or ($draftVal -match '\[图片\]')
    if ($hasDirectUiPlaceholder -and $draftIsAttachmentMarker) {
      return @{ ok = $true; reason = '' }
    }
    return @{ ok = $false; reason = 'UIA 未检测到任何图片附件预览、文件名或附件数量证据' }
  }
  if ($hasCount -and $attCount -ne $ExpectedImages.Count) {
    return @{ ok = $false; reason = "附件数量不匹配（实际=$attCount，期望=$($ExpectedImages.Count)）" }
  }
  if ($rawFiles.Count -eq 0) {
    return @{ ok = $false; reason = 'UIA 未读取到可核对的附件预览文件名' }
  }
  $actualSet = New-Object System.Collections.Generic.List[string]
  $seenAct = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($rf in $rawFiles) {
    $srf = ($rf + '').Trim()
    if (-not (Test-SafeAttachmentSegment $srf)) {
      return @{ ok = $false; reason = "附件预览文件名非法: '$srf'" }
    }
    $bn = [System.IO.Path]::GetFileName($srf).ToLowerInvariant()
    if ($seenAct.Add($bn)) { $actualSet.Add($bn) }
  }
  $actualSorted = @($actualSet | Sort-Object)
  if ($actualSorted.Count -ne $expectedSorted.Count) {
    return @{ ok = $false; reason = "附件文件名数量不匹配（预览=$($actualSorted -join ','), 期望=$($expectedSorted -join ',')）" }
  }
  for ($idx = 0; $idx -lt $expectedSorted.Count; $idx++) {
    if ($actualSorted[$idx] -ne $expectedSorted[$idx]) {
      return @{ ok = $false; reason = "附件文件名不匹配（预览=$($actualSorted -join ','), 期望=$($expectedSorted -join ',')）" }
    }
  }
  return @{ ok = $true; reason = '' }
}

function Send-ToFocusedInput([IntPtr]$expectHwnd, $winEl, $editEl, [string]$expectChat, [bool]$isDetached, [string]$txt, $imgs, $Ops = $null) {
  if ((Get-WxForegroundHwnd -Ops $Ops) -ne $expectHwnd) {
    [void](Invoke-WxForceForeground -hwnd $expectHwnd -Ops $Ops)
    Invoke-WxSleep -Ms 100 -Ops $Ops
  }
  Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -Ops $Ops
  $existingDraft = $editEl.TryGetValue()
  if ($null -eq $existingDraft) {
    throw "无法读取目标输入框草稿状态，已中止发送并保留用户内容: $expectChat"
  }
  if (-not [string]::IsNullOrWhiteSpace($existingDraft)) {
    throw "目标输入框已存在用户草稿，已中止发送并保留草稿: $expectChat"
  }
  $editEl.Focus()
  Invoke-WxSleep -Ms 60 -Ops $Ops
  Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
  $hasRemainingAttach = {
    try {
      $afterPrev = Read-WxAttachPreview -winEl $winEl -editEl $editEl -Ops $Ops
      if ($null -ne $afterPrev) {
        $remFiles = @($afterPrev.previewFileNames | Where-Object { $_ })
        $remCnt = if ($null -ne $afterPrev.attachmentCount -and "$($afterPrev.attachmentCount)".Trim() -ne '') { [int]$afterPrev.attachmentCount } else { 0 }
        if ($remFiles.Count -gt 0 -or $remCnt -gt 0) { return $true }
      }
    } catch {}
    return $false
  }

  $readEditValueFocused = {
    if ($null -eq $editEl) { return '' }
    $val = $null
    try { $val = $editEl.TryGetValue() } catch { $val = $null }
    if ($null -eq $val -and (Get-WxForegroundHwnd -Ops $Ops) -eq $expectHwnd) {
      try {
        $editEl.Focus()
        Invoke-WxSleep -Ms 30 -Ops $Ops
        $val = $editEl.TryGetValue()
      } catch { $val = $null }
    }
    return $val
  }

  $submitWxInput = {
    param([bool]$CheckAttach = $false)
    $submitted = $false
    if ($null -ne $winEl) {
      try {
        $btns = @($winEl.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtButton))
        for ($bi = $btns.Count - 1; $bi -ge 0; $bi--) {
          $bn = ($btns[$bi].Name + '').Trim()
          if ($bn -eq '发送(S)' -or $bn -eq '发送' -or $bn -match '^发送\(\d+\)$') {
            if ($btns[$bi].InvokeOrSelect()) { $submitted = $true; break }
          }
        }
      } catch {}
    }
    if (-not $submitted) {
      Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -Ops $Ops
      try { $editEl.Focus() } catch {}
      Invoke-WxSleep -Ms 30 -Ops $Ops
      Invoke-WxSendKeys -keys '{ENTER}' -Ops $Ops
      Invoke-WxSleep -Ms 120 -Ops $Ops
    } else {
      Invoke-WxSleep -Ms 120 -Ops $Ops
      $needsEnter = ($CheckAttach -and (& $hasRemainingAttach))
      if (-not $needsEnter -and $null -ne $editEl) {
        $lv = & $readEditValueFocused
        if ($null -eq $lv) { try { $lv = $editEl.TryGetValue() } catch {} }
        if ($null -eq $lv -or (-not [string]::IsNullOrWhiteSpace($lv))) { $needsEnter = $true }
      }
      if ($needsEnter) {
        Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -Ops $Ops
        try { $editEl.Focus() } catch {}
        Invoke-WxSendKeys -keys '{ENTER}' -Ops $Ops
        Invoke-WxSleep -Ms 120 -Ops $Ops
      }
    }
    if ($null -ne $editEl) {
      $stillLeft = & $readEditValueFocused
      $attachStillLeft = ($CheckAttach -and (& $hasRemainingAttach))
      if ((-not [string]::IsNullOrWhiteSpace($stillLeft)) -or $attachStillLeft) {
        # 若 SendKeys('{ENTER}') 被输入法或 DirectUI 吞键，复核前台窗口后用原生 keybd_event(VK_RETURN) 再兜底一次
        if ((Get-WxForegroundHwnd -Ops $Ops) -eq $expectHwnd) {
          try {
            $editEl.Focus()
            Invoke-WxSleep -Ms 30 -Ops $Ops
            Invoke-WxNativeEnter -Ops $Ops
            Invoke-WxSleep -Ms 120 -Ops $Ops
            $stillLeft = & $readEditValueFocused
            $attachStillLeft = ($CheckAttach -and (& $hasRemainingAttach))
          } catch {}
        }
      }
      if ((-not [string]::IsNullOrWhiteSpace($stillLeft)) -or $attachStillLeft) {
        try {
          if ((Get-WxForegroundHwnd -Ops $Ops) -eq $expectHwnd) {
            $editEl.Focus()
            Invoke-WxSleep -Ms 30 -Ops $Ops
            Invoke-WxSendKeys -keys '^a' -Ops $Ops
            Invoke-WxSendKeys -keys '{BACKSPACE}' -Ops $Ops
          }
        } catch {}
        throw "提交发送后输入框仍未清空（已自动清理本次残留，防止卡死后续消息）: $expectChat"
      }
    }
  }
  $textSent = $false
  $imageSent = $false
  if ($txt) {
    Set-WxClipboardText -txt $txt -Ops $Ops
    Invoke-WxSleep -Ms 40 -Ops $Ops
    Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
    Invoke-WxSendKeys -keys '^v' -Ops $Ops
    Invoke-WxSleep -Ms 150 -Ops $Ops
    Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
    $afterPaste = $editEl.TryGetValue()
    if ($null -eq $afterPaste) {
      throw "粘贴后无法读取输入框内容进行校验，已中止按回车以防误发: $expectChat"
    }
    $normActual = ($afterPaste -replace "`r`n", "`n").Trim()
    $normExpect = ($txt -replace "`r`n", "`n").Trim()
    if ([string]::IsNullOrWhiteSpace($normActual)) {
      # 首次 SendKeys('^v') 被吞键时，重聚焦并用 Win32 原生 keybd_event 重发 Ctrl+V
      try { $editEl.Focus() } catch {}
      Invoke-WxSleep -Ms 40 -Ops $Ops
      Set-WxClipboardText -txt $txt -Ops $Ops
      Invoke-WxSleep -Ms 40 -Ops $Ops
      Invoke-WxNativeCtrlV -Ops $Ops
      Invoke-WxSleep -Ms 150 -Ops $Ops
      Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
      $afterPaste = $editEl.TryGetValue()
      if ($null -eq $afterPaste) {
        throw "原生重试粘贴后仍无法读取输入框内容进行校验，已中止发送: $expectChat"
      }
      $normActual = ($afterPaste -replace "`r`n", "`n").Trim()
    }
    if ($normActual -ne $normExpect) {
      $actualPreview = ($normActual -replace "`n", '\n')
      if ($actualPreview.Length -gt 80) { $actualPreview = $actualPreview.Substring(0, 80) + '...' }
      $expectPreview = ($normExpect -replace "`n", '\n')
      if ($expectPreview.Length -gt 80) { $expectPreview = $expectPreview.Substring(0, 80) + '...' }
      throw "粘贴后输入框文本校验不匹配（疑似存在残留内容或切窗），实际='$actualPreview'，期望='$expectPreview'，已中止发送: $expectChat"
    }
    & $submitWxInput $false
    Invoke-WxSleep -Ms 120 -Ops $Ops
    $textSent = $true
  }
  if ($imgs -and $imgs.Count -gt 0) {
    try {
      Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
      Set-WxClipboardFiles -paths $imgs -Ops $Ops
      Invoke-WxSleep -Ms 50 -Ops $Ops
      Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
      Invoke-WxSendKeys -keys '^v' -Ops $Ops
      $pollLimit = if ($Ops -and $null -ne $Ops.AttachmentPollLimit) { [int]$Ops.AttachmentPollLimit } else { 8 }
      $pollIntervalMs = if ($Ops -and $null -ne $Ops.AttachmentPollIntervalMs) { [int]$Ops.AttachmentPollIntervalMs } else { 80 }
      $attachCheck = @{ ok = $false; reason = '未开始附件状态校验' }
      for ($attempt = 0; $attempt -lt $pollLimit; $attempt++) {
        if ($attempt -gt 0) {
          Invoke-WxSleep -Ms $pollIntervalMs -Ops $Ops
        }
        Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
        $attachCheck = Test-WxAttachReady -winEl $winEl -editEl $editEl -ExpectedImages $imgs -Ops $Ops
        if ($attachCheck.ok) { break }
      }
      if (-not $attachCheck.ok) {
        throw "粘贴图片后附件校验失败，已禁止发送回车（$($attachCheck.reason)）: $expectChat"
      }
      Assert-TargetContext -expectHwnd $expectHwnd -editEl $editEl -expectChat $expectChat -isDetached $isDetached -RequireFocused -Ops $Ops
      & $submitWxInput $true
      Invoke-WxSleep -Ms 150 -Ops $Ops
      $imageSent = $true
    } catch {
      try {
        if ((Get-WxForegroundHwnd -Ops $Ops) -eq $expectHwnd) {
          $editEl.Focus()
          Invoke-WxSleep -Ms 30 -Ops $Ops
          Invoke-WxSendKeys -keys '^a' -Ops $Ops
          Invoke-WxSendKeys -keys '{BACKSPACE}' -Ops $Ops
        }
      } catch {}
      if ($textSent) {
        return @{ ok = $false; partial = $true; textSent = $true; imageSent = $false; error = $_.Exception.Message }
      }
      throw
    }
  }
  return @{ ok = $true; partial = $false; textSent = $textSent; imageSent = $imageSent }
}

function Post-TextBackground([IntPtr]$hwnd, [string]$text) {
  try {
    $el = [WxWin32Native]::FromHandle($hwnd)
    $targetHwnd = $hwnd
    if ($el) {
      $edits = @($el.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtEdit))
      if ($edits.Count -gt 0) {
        $editHwnd = $edits[$edits.Count - 1].NativeHwnd
        if ($editHwnd -ne [IntPtr]::Zero) {
          $targetHwnd = $editHwnd
        }
      }
    }
    $lines = $text -replace "`r`n", "`n" -split "`n"
    for ($i = 0; $i -lt $lines.Length; $i++) {
      foreach ($ch in $lines[$i].ToCharArray()) {
        [void][WxWin32Native]::PostMessage($targetHwnd, [WxWin32Native]::WM_CHAR, [IntPtr][int][char]$ch, [IntPtr]0)
        Start-Sleep -Milliseconds 2
      }
      if ($i -lt ($lines.Length - 1)) {
        [void][WxWin32Native]::PostMessage($targetHwnd, [WxWin32Native]::WM_KEYDOWN, [IntPtr][WxWin32Native]::VK_RETURN, [IntPtr]0)
        [void][WxWin32Native]::PostMessage($targetHwnd, [WxWin32Native]::WM_KEYUP, [IntPtr][WxWin32Native]::VK_RETURN, [IntPtr]0)
        Start-Sleep -Milliseconds 30
      }
    }
    [void][WxWin32Native]::PostMessage($targetHwnd, [WxWin32Native]::WM_KEYDOWN, [IntPtr][WxWin32Native]::VK_RETURN, [IntPtr]0)
    [void][WxWin32Native]::PostMessage($targetHwnd, [WxWin32Native]::WM_KEYUP, [IntPtr][WxWin32Native]::VK_RETURN, [IntPtr]0)
    return $true
  } catch {
    return $false
  }
}

if ($LoadLibOnly) {
  return
}

if ($Action -eq 'check') {
  $proc = Find-WeChatProcess
  $obj = @{
    ok = $true
    platform = 'win32'
    nativeEngine = 'dotnet-uia'
    nativeReady = $true
    wechatRunning = $proc.running
    wechatProcess = $proc.name
    wechatIs4x = $proc.is4x
  }
  Write-Output ($obj | ConvertTo-Json -Compress)
  exit 0
}

if ($Action -eq 'diagnose-chat') {
  $diagChatId = ($SampleChatId + '').Trim()
  if (-not $diagChatId -and $ChatName) {
    try {
      [WxWin32Native]::EnsureUia()
      $wins = @(Get-DetachedChatWindows | Where-Object { $_.Item2 -eq $ChatName })
      if ($wins.Count -gt 0) {
        $wRoot = [WxWin32Native]::FromHandle($wins[0].Item1)
        $diagChatId = Get-NodeChatId -Node $wRoot
      }
      if (-not $diagChatId) {
        foreach ($mw in @(Get-MainWindowHandles)) {
          $mRoot = [WxWin32Native]::FromHandle($mw.Item1)
          if ($null -eq $mRoot) { continue }
          foreach ($l in @($mRoot.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtList))) {
            if ($l.Name -eq '会话') {
              foreach ($it in @($l.FindByType([WxWin32Native]::ScopeChildren, [WxWin32Native]::CtListItem))) {
                $nm = ($it.Name + '').Trim()
                if ($nm -eq $ChatName -or $nm -match ('^' + [regex]::Escape($ChatName) + '\d+条新消息$')) {
                  $diagChatId = Get-NodeChatId -Node $it
                  break
                }
              }
              break
            }
          }
          if ($diagChatId) { break }
        }
      }
    } catch {}
  }
  $diagOut = Build-DiagnoseChatOutput -ChatId $diagChatId -AccountId $AccountName
  Write-Output ($diagOut | ConvertTo-Json -Compress)
  exit 0
}

[WxWin32Native]::EnsureUia()

if ($Action -eq 'poll') {
  $pollWxPids = Get-WeChatPidSet
  $watchSet = New-Object System.Collections.Generic.HashSet[string]
  if ($WatchCsv) {
    foreach ($part in ($WatchCsv -split '[,，;\r\n]+')) {
      $p = $part.Trim()
      if ($p) { [void]$watchSet.Add($p) }
    }
  }
  $wxSystemChatNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($sysName in @(
    '订阅号', '订阅号消息', '折叠的群聊', '折叠置顶聊天', '服务通知',
    '微信支付', '微信团队', '腾讯新闻', '文件传输助手', '公众号',
    '视频号', '看一看', '微信运动', '腾讯客服', '朋友圈',
    '新朋友', '群通知', '微信游戏'
  )) {
    [void]$wxSystemChatNames.Add($sysName)
  }
  $items = New-Object System.Collections.ArrayList

  # 1. 读取已独立弹出的聊天窗口尾条
  foreach ($w in (Get-DetachedChatWindows)) {
    $title = $w.Item2
    if ($wxSystemChatNames.Contains($title)) { continue }
    if ($watchSet.Count -gt 0 -and -not $watchSet.Contains($title)) { continue }
    try {
      $winEl = [WxWin32Native]::FromHandle($w.Item1)
      if (-not $winEl) { continue }
      $lists = @($winEl.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtList))
      $targetList = $null
      foreach ($l in $lists) {
        if ($l.Name -eq '消息') { $targetList = $l; break }
      }
      if (-not $targetList -and $lists.Count -gt 0) { $targetList = $lists[$lists.Count - 1] }
      if (-not $targetList) { continue }
      $children = @($targetList.FindByType([WxWin32Native]::ScopeChildren, [WxWin32Native]::CtListItem))
      $startIdx = [Math]::Max(0, $children.Count - 6)
      for ($i = $startIdx; $i -lt $children.Count; $i++) {
        $li = $children[$i]
        $raw = ($li.Name + '').Trim()
        if (-not $raw -or $raw -in @('查看更多消息', '以下为新消息', '以上是打招呼的内容')) { continue }
        $texts = @($li.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtText))
        $subList = @()
        foreach ($t in $texts) {
          $tv = ($t.Name + '').Trim()
          if ($tv) { $subList += $tv }
        }
        $senderName = $title
        $msgText = $raw
        $isGroup = $false
        if ($subList.Count -ge 2 -and $subList[0] -ne $raw) {
          $senderName = $subList[0]
          $msgText = ($subList[1..($subList.Count - 1)] -join ' ').Trim()
          $isGroup = ($senderName -ne $title)
        }
        $winHwndStr = "$($w.Item1.ToInt64())"
        $winIdStr = "detached:$winHwndStr"
        $chatKeyStr = if ($AccountName) { "$AccountName|$title" } else { "$winIdStr|$title" }
        $hasImgCtrl = (@($li.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtImage)).Count -gt 0)
        $isImageLike = ($msgText -match '^\[(图片|动画表情)\]$') -or ($hasImgCtrl -and $raw -match '^\[(图片|动画表情)\]$')
        $nodeChatId = if ($isImageLike) {
          $cid = Get-NodeChatId -Node $li
          if (-not $cid) { $cid = Get-NodeChatId -Node $winEl }
          $cid
        } else { '' }
        $rawAttachFile = if ($isImageLike) { Get-NodeAttachFileName -Node $li } else { '' }
        $imgMeta = Build-IncomingImageMeta -IsImageLike $isImageLike -AccountId $AccountName -ChatId $nodeChatId -RawFileName $rawAttachFile
        $winIsAtMe = ($raw -match '\[有人@我\]') -or ($msgText -match '\[有人@我\]')
        [void]$items.Add(@{
          source = 'window'
          accountId = $AccountName
          windowId = $winIdStr
          chatKey = $chatKeyStr
          chatName = $title
          isGroup = $isGroup
          isAtMe = [bool]$winIsAtMe
          senderName = $senderName
          text = $msgText
          isImageLike = [bool]$isImageLike
          isImageMessage = $imgMeta.isImageMessage
          attachmentAccountId = $imgMeta.attachmentAccountId
          attachmentChatHash = $imgMeta.attachmentChatHash
          attachmentFileName = $imgMeta.attachmentFileName
        })
      }
    } catch {}
  }

  # 2. 读取主窗口左侧会话列表预览（兼容所有已打开的微信 3.9 主窗口）
  foreach ($mw in (Get-MainWindowHandles)) {
    try {
      $mainEl = [WxWin32Native]::FromHandle($mw.Item1)
      if (-not $mainEl) { continue }
      $lists = @($mainEl.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtList))
      $sessList = $null
      foreach ($l in $lists) {
        if ($l.Name -eq '会话') { $sessList = $l; break }
      }
      if (-not $sessList -and $lists.Count -gt 0) { $sessList = $lists[0] }
      if (-not $sessList) { continue }
      $rows = @($sessList.FindByType([WxWin32Native]::ScopeChildren, [WxWin32Native]::CtListItem))
      $lim = [Math]::Min(20, $rows.Count)
      for ($i = 0; $i -lt $lim; $i++) {
        $rowEl = $rows[$i]
        $raw = ($rowEl.Name + '').Trim()
        if (-not $raw) { continue }

        $cname = ''
        $preview = ''
        $rawSummary = $raw

        $lines = @($raw -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        if ($lines.Count -ge 2) {
          $cname = $lines[0]
          $preview = $lines[$lines.Count - 1]
        } else {
          $unreadBadge = ''
          if ($raw -match '(\d+)条新消息$') {
            $unreadBadge = $Matches[1]
          }
          $textEls = @($rowEl.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtText))
          $vals = @()
          foreach ($t in $textEls) {
            $tv = ($t.Name + '').Trim()
            if ($tv) { $vals += $tv }
          }
          if ($vals.Count -ge 1) {
            $cname = $vals[0]
            $rest = @()
            for ($k = 1; $k -lt $vals.Count; $k++) {
              $v = $vals[$k]
              if ($k -eq ($vals.Count - 1) -and $unreadBadge -and $v -eq $unreadBadge) { continue }
              if (Test-IsTimestampText $v) { continue }
              $rest += $v
            }
            # 若最后一项是纯未读角标数字且前面已有预览正文，剥离尾部的未读数字避免出现 "有些慢 2" / "认一次新名字。 20"
            if ($rest.Count -ge 2 -and $rest[$rest.Count - 1] -match '^\d{1,3}\+?$') {
              if (-not $unreadBadge) { $unreadBadge = $rest[$rest.Count - 1] }
              $rest = @($rest[0..($rest.Count - 2)])
            }
            if ($rest.Count -gt 0) {
              $preview = ($rest -join ' ').Trim()
            }
            # rawSummary 不含时间戳，避免整分钟/跨午夜时钟跳变（如 23:59 -> 00:00）误触发旧消息回弹
            $rawSummary = "$cname|$preview|$unreadBadge"
          }
        }

        if (-not $cname -or -not $preview) { continue }
        if ($wxSystemChatNames.Contains($cname)) { continue }
        if ($watchSet.Count -gt 0 -and -not $watchSet.Contains($cname)) { continue }

        $cleanPreview = $preview.Trim()
        $sessIsAtMe = $false
        while ($cleanPreview -match '^\[(?:\d+条|有人@我|有全体消息)\]\s*') {
          if ($cleanPreview -match '^\[有人@我\]') { $sessIsAtMe = $true }
          $cleanPreview = ($cleanPreview -replace '^\[(?:\d+条|有人@我|有全体消息)\]\s*', '').Trim()
        }
        # 仅当剥离角标后预览明确以 [草稿] 开头时才跳过；正文中出现的“[草稿]”不得误丢弃来信
        if ($cleanPreview -match '^\[草稿\]') { continue }
        if (-not $cleanPreview) { continue }

        $isGroup = $false
        $senderName = $cname
        $txt = $cleanPreview
        if ($cleanPreview -match '^([^:：]{1,24})[:：]\s*(.+)$' -and -not ($cleanPreview -like 'http*')) {
          $senderName = $Matches[1].Trim()
          $txt = $Matches[2].Trim()
          $isGroup = ($senderName -ne $cname)
        }
        $mainHwndStr = "$($mw.Item1.ToInt64())"
        $winIdStr = "main:$mainHwndStr"
        $chatKeyStr = if ($AccountName) {
          "$AccountName|$cname"
        } elseif ($pollWxPids.Count -gt 1) {
          "$winIdStr|$cname"
        } else {
          $cname
        }
        $isImageLike = ($txt -match '^\[(图片|动画表情)\]$')
        $nodeChatId = if ($isImageLike) { Get-NodeChatId -Node $rowEl } else { '' }
        $rawAttachFile = if ($isImageLike) { Get-NodeAttachFileName -Node $rowEl } else { '' }
        $imgMeta = Build-IncomingImageMeta -IsImageLike $isImageLike -AccountId $AccountName -ChatId $nodeChatId -RawFileName $rawAttachFile
        [void]$items.Add(@{
          source = 'session'
          accountId = $AccountName
          windowId = $winIdStr
          chatKey = $chatKeyStr
          chatName = $cname
          isGroup = $isGroup
          isAtMe = [bool]$sessIsAtMe
          senderName = $senderName
          text = $txt
          rawSummary = $rawSummary
          isImageLike = [bool]$isImageLike
          isImageMessage = $imgMeta.isImageMessage
          attachmentAccountId = $imgMeta.attachmentAccountId
          attachmentChatHash = $imgMeta.attachmentChatHash
          attachmentFileName = $imgMeta.attachmentFileName
        })
      }
    } catch {}
  }

  Write-Output (ConvertTo-Json -InputObject @($items) -Compress -Depth 4)
  exit 0
}

if ($Action -eq 'send') {
  $text = if ($TextBase64) { [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($TextBase64)) } else { '' }
  $images = @()
  if ($ImagesJsonBase64) {
    $rawJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($ImagesJsonBase64))
    $parsed = $rawJson | ConvertFrom-Json
    if ($parsed) { $images = @($parsed | Where-Object { $_ -and (Test-Path $_) }) }
  }

  $expectedWinType = ''
  $expectedWinHwnd = [Int64]0
  if ($WindowId) {
    if ($WindowId -match '^(main|detached):(-?\d+)$') {
      $expectedWinType = $Matches[1]
      $expectedWinHwnd = [Int64]$Matches[2]
    } else {
      throw "无效的目标窗口标识 WindowId: $WindowId"
    }
  }
  $allWxPids = Get-WeChatPidSet
  $mainWinsAll = @(Get-MainWindowHandles | Where-Object { $_ -and ($_.Item1 -is [IntPtr]) -and $_.Item1 -ne [IntPtr]::Zero })

  # 1. 存在匹配目标的独立聊天窗口时，严格唯一精确匹配标题，并受 WindowId/多账号防串号约束
  if (-not $expectedWinType -or $expectedWinType -eq 'detached') {
    $detachedMatches = @(Get-DetachedChatWindows | Where-Object { $_.Item2 -eq $ChatName })
    if ($expectedWinType -eq 'detached') {
      $detachedMatches = @($detachedMatches | Where-Object { $_.Item1.ToInt64() -eq $expectedWinHwnd })
      if ($detachedMatches.Count -eq 0) {
        throw "未找到绑定独立窗口 ($WindowId) 对应的微信会话，已中止发送: $ChatName"
      }
    } elseif ($allWxPids.Count -gt 1 -and -not $AccountName) {
      throw "检测到多个微信实例同时运行且未绑定 WindowId/账号，禁止匹配独立窗口以防串号: $ChatName"
    }
    if ($detachedMatches.Count -gt 1) {
      throw "存在多个同名独立聊天窗口，无法确认目标账号/会话，已中止发送: $ChatName"
    }
    if ($detachedMatches.Count -eq 1) {
      $matchedDetached = $detachedMatches[0]
      $winEl = [WxWin32Native]::FromHandle($matchedDetached.Item1)
      if ($winEl) {
        [void][WxWin32Native]::ForceForeground($matchedDetached.Item1)
        Start-Sleep -Milliseconds 120
        $dEdits = @($winEl.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtEdit) | Where-Object { $_.Name -ne '搜索' })
        if ($dEdits.Count -gt 0) {
          $detInput = $dEdits[$dEdits.Count - 1]
          $detRes = Send-ToFocusedInput -expectHwnd $matchedDetached.Item1 -winEl $winEl -editEl $detInput -expectChat $ChatName -isDetached $true -txt $text -imgs $images
          $detRes['channel'] = 'uia3-detached'
          Write-Output ($detRes | ConvertTo-Json -Compress)
          exit 0
        }
      }
    }
  }

  # 2. 回退主窗口 UIA3 切会话 + 剪贴板粘贴发送（严格绑定 WindowId / 账号，遇多开无法区分或同名歧义立即中止）
  $mainWins = $mainWinsAll
  if ($expectedWinType -eq 'main') {
    $matchedMain = @($mainWins | Where-Object { $_.Item1.ToInt64() -eq $expectedWinHwnd })
    if ($matchedMain.Count -gt 0) {
      $mainWins = $matchedMain
    } elseif (-not $AccountName -and $allWxPids.Count -eq 1 -and $mainWinsAll.Count -eq 1) {
      # 单开单窗口重启微信后 HWND 变化：确认唯一进程+唯一主窗口时安全回退
      $mainWins = $mainWinsAll
    } else {
      throw "未找到绑定主窗口 ($WindowId)，已中止发送以防跨号误发: $ChatName"
    }
  } elseif ($AccountName) {
    $byAccount = @($mainWins | Where-Object { $_.Item2 -eq $AccountName })
    if ($byAccount.Count -gt 0) {
      $mainWins = $byAccount
    } elseif ($mainWins.Count -gt 1 -or $allWxPids.Count -gt 1) {
      throw "无法在多个微信窗口中唯一确认账号 '$AccountName' 的窗口，已中止发送: $ChatName"
    }
  } elseif ($mainWins.Count -gt 1 -or $allWxPids.Count -gt 1) {
    throw "存在多个微信账号/主窗口且未绑定账号或 WindowId，已中止发送以防串号: $ChatName"
  }
  if ($mainWins.Count -eq 0) {
    throw '未找到运行中的 PC 微信 3.9 主窗口（请确保微信 3.9 主窗口未最小化或藏到托盘）'
  }

  function Find-ChatInputEdit($rootEl, [string]$expectChat = '') {
    $allEdits = @($rootEl.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtEdit))
    $chatEdits = @($allEdits | Where-Object { $_.Name -ne '搜索' })
    if ($chatEdits.Count -eq 0) { return $null }
    if ($expectChat) {
      foreach ($ce in $chatEdits) {
        if ($ce.Name -eq $expectChat) { return $ce }
      }
      return $null
    }
    return $chatEdits[$chatEdits.Count - 1]
  }

  $escapedChat = [regex]::Escape($ChatName)
  $targetHwnd = [IntPtr]::Zero
  $targetWinEl = $null
  $inputEdit = $null

  # 2a) 检查所有主窗口是否已打开同名目标会话（超过 1 个主窗口同时打开同名目标时中止以防双开串号）
  $openHits = @()
  foreach ($mw in $mainWins) {
    $h = [IntPtr]$mw.Item1
    $el = [WxWin32Native]::FromHandle($h)
    if (-not $el) { continue }
    $hit = Find-ChatInputEdit $el $ChatName
    if ($hit) { $openHits += @{ hwnd = $h; root = $el; edit = $hit } }
  }
  if ($openHits.Count -gt 1) {
    throw "检测到多个微信主窗口同时打开同名目标，无法区分账号，已中止发送: $ChatName"
  }
  if ($openHits.Count -eq 1) {
    $targetHwnd = $openHits[0].hwnd
    $targetWinEl = $openHits[0].root
    $inputEdit = $openHits[0].edit
  }

  # 2b) 否则扫描所有主窗口的左侧列表，先检查是否存在同名歧义（>1 个精确匹配），唯一时再 Select + 复核
  if (-not $inputEdit) {
    $candidateItems = @()
    foreach ($mw in $mainWins) {
      $h = [IntPtr]$mw.Item1
      $el = [WxWin32Native]::FromHandle($h)
      if (-not $el) { continue }
      $listItems = @($el.FindByType([WxWin32Native]::ScopeDescendants, [WxWin32Native]::CtListItem))
      foreach ($li in $listItems) {
        $nm = ($li.Name + '').Trim()
        if ($nm -eq $ChatName -or $nm -match "^${escapedChat}\d+条新消息$") {
          $candidateItems += @{ hwnd = $h; root = $el; item = $li }
        }
      }
    }
    if ($candidateItems.Count -gt 1) {
      throw "会话列表存在多个同名目标，无法安全区分，已中止发送: $ChatName"
    }
    if ($candidateItems.Count -eq 1) {
      $c = $candidateItems[0]
      [void][WxWin32Native]::ForceForeground($c.hwnd)
      Start-Sleep -Milliseconds 100
      if ($c.item.InvokeOrSelect()) {
        Start-Sleep -Milliseconds 180
        $hit = Find-ChatInputEdit $c.root $ChatName
        if ($hit) {
          $targetHwnd = $c.hwnd
          $targetWinEl = $c.root
          $inputEdit = $hit
        }
      }
    }
  }

  # 2c) 若存在唯一主窗口且 Select 仅高亮未真正切窗，谨慎走 Ctrl+F 搜索切换（逐动作确认键盘焦点确实落在“搜索”框且粘贴内容一致）
  if (-not $inputEdit -and $mainWins.Count -eq 1) {
    $h = [IntPtr]$mainWins[0].Item1
    $el = [WxWin32Native]::FromHandle($h)
    if ($el) {
      [void][WxWin32Native]::ForceForeground($h)
      Start-Sleep -Milliseconds 100
      if ([WxWin32Native]::GetForegroundWindow() -eq $h) {
        [System.Windows.Forms.SendKeys]::SendWait('^f')
        Start-Sleep -Milliseconds 120
        $searchFocus = [WxWin32Native]::GetFocusedElement()
        if ($null -eq $searchFocus -or $searchFocus.ControlType -ne [WxWin32Native]::CtEdit -or ($searchFocus.Name + '').Trim() -ne '搜索' -or -not $searchFocus.HasKeyboardFocus) {
          throw "Ctrl+F 后焦点未进入微信搜索框（实际焦点='$($searchFocus.Name)'），已中止搜索以防误替换草稿: $ChatName"
        }
        [System.Windows.Forms.Clipboard]::SetText($ChatName)
        Start-Sleep -Milliseconds 40
        $searchFocus2 = [WxWin32Native]::GetFocusedElement()
        if ([WxWin32Native]::GetForegroundWindow() -ne $h -or $null -eq $searchFocus2 -or ($searchFocus2.Name + '').Trim() -ne '搜索' -or -not $searchFocus2.HasKeyboardFocus) {
          throw "搜索框粘贴前窗口或焦点变更，已中止发送: $ChatName"
        }
        [System.Windows.Forms.SendKeys]::SendWait('^a^v')
        Start-Sleep -Milliseconds 200
        $searchVal = $searchFocus2.TryGetValue()
        if ($null -eq $searchVal -or $searchVal.Trim() -ne $ChatName.Trim()) {
          throw "搜索框粘贴结果校对不匹配（实际='$searchVal'，期望='$ChatName'），已中止回车"
        }
        Start-Sleep -Milliseconds 350
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        Start-Sleep -Milliseconds 350
        $hit = Find-ChatInputEdit $el $ChatName
        if ($hit) {
          $targetHwnd = $h
          $targetWinEl = $el
          $inputEdit = $hit
        }
      }
    }
  }

  if (-not $inputEdit -or $targetHwnd -eq [IntPtr]::Zero) {
    throw "未能切换到目标微信会话（已拦截以防串台误发到其他聊天）: $ChatName"
  }

  $sendRes = Send-ToFocusedInput -expectHwnd $targetHwnd -winEl $targetWinEl -editEl $inputEdit -expectChat $ChatName -isDetached $false -txt $text -imgs $images
  $sendRes['channel'] = 'uia3'
  Write-Output ($sendRes | ConvertTo-Json -Compress)
  exit 0
}
