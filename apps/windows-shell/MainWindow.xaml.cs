using System.Text.Json;
using System.IO;
using System.Net.Http;
using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Web.WebView2.Core;
using NikkiSync.WindowsShell.Services;

namespace NikkiSync.WindowsShell;

public partial class MainWindow : Window
{
    private readonly DesktopWindowLifecycle _lifecycle = new();
    private readonly ServiceProcessHost _service;
    private readonly int _desktopPort;
    private readonly HttpHealthClient _health = HttpHealthClient.CreateLoopback();
    private readonly AutostartService _autostart = new(new RegistryRunEntryStore());
    private readonly TrayService _tray = new();
    private Uri? _controlOrigin;
    private WebViewPowerController? _viewPower;
    private StartupPageGate? _pageGate;
    private string? _runtimeDirectory;
    private string? _gameRoot;
    private string _startupPhase = "runtime";
    private PayloadPreparationStep _runtimeStep = PayloadPreparationStep.ReadManifest;
    private readonly object _startupContent;
    private readonly RetryableStartupInitialization _browserInitialization = new();
    private readonly CancellationTokenSource _startupCancellation = new();
    private readonly System.Windows.Threading.DispatcherTimer _startupTimer = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly Stopwatch _startupWatch = new();
    private readonly string? _verificationDirectory;
    private readonly bool _autoProgramUpdates;
    private readonly TaskCompletionSource<bool> _startupCompleted = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public Task<bool> StartupCompleted => _startupCompleted.Task;
    public Dictionary<string, double> StartupTimings { get; } = new();
    private VerifiedUpdate? _availableUpdate;
    private UpdateWindow? _updateWindow;
    private bool _networkAuthorizationBusy;
    private readonly TemporaryHotspot _temporaryHotspot=new();
    private bool _networkRuleAuthorized,_networkRuleOwned;
    private int _networkAuthorizationRevision;
    private bool _extraFolderPickerOpen;
    private bool _diagnosticExportBusy;
    private bool _supportSubmitBusy;
    private bool _serviceRestartBusy;
    private bool _startupInProgress=true;
    private string? _autostartMessage;
    private int? _lastNetworkRepairCode;
    private string? _lastNetworkRepairOperation;
    private string? _lastNetworkRepairState;

    public MainWindow(int desktopPort = 28950, string? verificationDirectory = null, bool autoProgramUpdates = true)
    {
        _desktopPort = desktopPort;
        _autoProgramUpdates = autoProgramUpdates;
        _service = new(new ProcessServiceFactory(), _health, desktopPort: desktopPort);
        _verificationDirectory = verificationDirectory;
        InitializeComponent();
        var workArea=SystemParameters.WorkArea;
        MinHeight=Math.Min(MinHeight,workArea.Height);Height=Math.Min(Height,workArea.Height);
        MinWidth=Math.Min(MinWidth,workArea.Width);Width=Math.Min(Width,workArea.Width);
        NativeBuildText.Text=$"电脑端 {DesktopRelease.Version} · 构建 {DesktopRelease.Build}";
        UpdateNativeRecoveryActions();
        _startupContent = MainSurface.Content;
        _startupTimer.Tick += (_, _) => StartupElapsed.Text = $"已等待 {(int)_startupWatch.Elapsed.TotalSeconds} 秒";
        ControlPage.DefaultBackgroundColor = System.Drawing.Color.FromArgb(255, 248, 240);
        Loaded += OnLoaded;
        Closing += OnClosing;
        IsVisibleChanged += async (_, _) => await UpdateViewPowerAsync();
        StateChanged += async (_, _) => await UpdateViewPowerAsync();
        _tray.ShowRequested += (_, _) => ActivateFromSecondaryInstance();
        _tray.ExitRequested += async (_, _) => await ExitAsync();
    }

    public void ActivateFromSecondaryInstance()
    {
        if (!Dispatcher.CheckAccess())
        {
            Dispatcher.BeginInvoke(new Action(ActivateFromSecondaryInstance));
            return;
        }

        Show();
        WindowState = WindowState.Normal;
        Activate();
    }

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        _startupInProgress=true;NativeRecoveryStatus.Text="正在准备同步服务…";UpdateNativeRecoveryActions();
        Loaded -= OnLoaded;
        // Verification and short-lived update/network helpers must never change
        // the real user's startup entry. Helpers do not create this window.
        if (_verificationDirectory is null)
        {
            try { _autostart.RefreshEnabledPath(Environment.ProcessPath ?? throw new InvalidOperationException()); }
            catch { _autostartMessage = "自启动路径未能更新，请在启动偏好中重新开启；若仍失败，请检查 Windows 启动应用设置。"; }
        }
        _startupWatch.Restart();
        StartupTimings.Clear();
        _runtimeStep = PayloadPreparationStep.ReadManifest;
        _startupTimer.Start();
        try
        {
            _startupPhase = "runtime";
            RecordStartupTimings("starting");
            StartupText.Text = "1 / 4 · 检查并准备运行文件…";
            StartupProgress.IsIndeterminate = false;
            var lastProgress = DateTime.MinValue;
            _runtimeDirectory = await Task.Run(() => RuntimePayload.Prepare(_verificationDirectory is null ? null : Path.Combine(_verificationDirectory, "runtime-cache"), progress: value =>
            {
                if (value < 1 && DateTime.UtcNow - lastProgress < TimeSpan.FromMilliseconds(100)) return;
                lastProgress = DateTime.UtcNow;
                Dispatcher.BeginInvoke(new Action(() => StartupProgress.Value = value * 100));
            }, step: value => _runtimeStep = value));
            _startupCancellation.Token.ThrowIfCancellationRequested();
            StartupTimings["runtimeReadyMs"] = _startupWatch.Elapsed.TotalMilliseconds;
            StartupText.Text = "2 / 4 · 准备界面显示组件…";
            _startupPhase = "webview";
            RecordStartupTimings("starting");
            StartupProgress.IsIndeterminate = true;
            // Windows special-folder lookup does not honor a diagnostic LOCALAPPDATA override.
            await _browserInitialization.EnsureAsync(async () =>
            {
                var environment = await CoreWebView2Environment.CreateAsync(null, _verificationDirectory is null ? Path.Combine(RuntimePayload.UserDirectory, "webview2") : Path.Combine(_verificationDirectory, "localdata", "NikkiSync", "webview2"));
                await ControlPage.EnsureCoreWebView2Async(environment);
            });
            _startupCancellation.Token.ThrowIfCancellationRequested();
            StartupTimings["browserReadyMs"] = _startupWatch.Elapsed.TotalMilliseconds;
            StartupText.Text = "3 / 4 · 正在同步相册并启动连接服务…";
            if (_verificationDirectory is null)
            {
                try
                {
                    using var http = new UpdateHttp();
                    var icons = new IconPackUpdater(RuntimePayload.UserDirectory, DesktopRelease.ReadPublicKey(),
                        (url, limit, token) => http.GetBytesAsync(new Uri(url), limit, token));
                    bool activated = await Task.Run(() => icons.ActivatePrepared(), _startupCancellation.Token);
                    if (activated) _tray.Notify("素材更新完成", "本地素材已更新。");
                    using var embeddedIcons = typeof(IconPackUpdater).Assembly.GetManifestResourceStream(
                        IconPackUpdater.InitialPackResource);
                    bool installed = await Task.Run(() => embeddedIcons is null
                        ? icons.InstallInitialPack(Path.Combine(AppContext.BaseDirectory,
                            IconPackUpdater.InitialPackFileName), _startupCancellation.Token)
                        : icons.InstallInitialPack(embeddedIcons, _startupCancellation.Token), _startupCancellation.Token);
                    if (installed) _tray.Notify("本地图标安装完成", "完整素材包已就绪，以后有新部件会自动更新。");
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                    System.Diagnostics.Debug.WriteLine("Icon update activation failed: " + error.GetType().Name);
                    _tray.Notify("本地图标暂不可用", "请重新下载电脑助手，或稍后再试。");
                }
            }
            _startupPhase = "service";
            RecordStartupTimings("starting");
            if (_verificationDirectory is not null)
            {
                await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.Render);
                var surface = (FrameworkElement)Content;
                var snapshot = new System.Windows.Media.Imaging.RenderTargetBitmap((int)surface.ActualWidth, (int)surface.ActualHeight, 96, 96, System.Windows.Media.PixelFormats.Pbgra32);
                snapshot.Render(surface);
                var encoder = new System.Windows.Media.Imaging.PngBitmapEncoder();
                encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(snapshot));
                using var image = File.Create(Path.Combine(_verificationDirectory, "startup-screen.png"));
                encoder.Save(image);
            }
            var endpoint = await _service.StartAsync(_runtimeDirectory, _startupCancellation.Token, _gameRoot,
                new Progress<ScanStartupProgress>(work => StartupText.Text = work.Stage switch
                {
                    "scan-index" => $"3 / 4 · 正在建立相册索引：已处理 {work.AssetsProcessed:N0} 项…",
                    "scan-watch" => "3 / 4 · 正在完成扫描并建立相册监听…",
                    _ => $"3 / 4 · 正在扫描相册：已检查 {work.FilesCompleted:N0} 个文件，已读取 {work.BytesRead / 1073741824d:F2} GB…"
                }));
            StartupTimings["serviceReadyMs"] = _startupWatch.Elapsed.TotalMilliseconds;
            _controlOrigin = new Uri(endpoint.GetLeftPart(UriPartial.Authority));
            _pageGate = new StartupPageGate(new Uri(_controlOrigin, "/"));
            _viewPower = new WebViewPowerController(
                async () =>
                {
                    // Let the WPF wrapper propagate Visibility to the native controller.
                    await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.Background);
                    return await ControlPage.CoreWebView2.TrySuspendAsync();
                },
                active => ControlPage.Visibility = _pageGate.ShouldShowBrowser(active) ? Visibility.Visible : Visibility.Collapsed,
                () => ControlPage.CoreWebView2.Resume());
            ControlPage.CoreWebView2.NavigationStarting -= OnNavigationStarting;
            ControlPage.CoreWebView2.WebMessageReceived -= OnWebMessageReceived;
            ControlPage.CoreWebView2.NavigationStarting += OnNavigationStarting;
            ControlPage.CoreWebView2.WebMessageReceived += OnWebMessageReceived;
            StartupText.Text = "4 / 4 · 正在打开电脑相册…";
            _startupPhase = "dashboard";
            RecordStartupTimings("starting");
            await WaitForDashboardAsync(_startupCancellation.Token);
            _startupTimer.Stop();
            StartupPanel.Visibility = Visibility.Collapsed;
            await UpdateViewPowerAsync();
            StartupTimings["dashboardReadyMs"] = _startupWatch.Elapsed.TotalMilliseconds;
            RecordStartupTimings("ready");
            _startupCompleted.TrySetResult(true);
            if (_verificationDirectory is null)
            {
                _ = Task.Run(() => { try { UpdateInstaller.CleanupCompletedJobs(); } catch (IOException) { } catch (InvalidDataException) { } });
                _ = CheckForUpdatesQuietlyAsync();
                _ = CheckIconUpdatesQuietlyAsync();
            }
        }
        catch (OperationCanceledException) when (_startupCancellation.IsCancellationRequested)
        { _startupTimer.Stop(); RecordStartupTimings("cancelled"); _startupCompleted.TrySetResult(false); }
        catch (Exception error)
        {
            _startupTimer.Stop();
            RecordStartupTimings("failed");
            _viewPower?.Stop();
            ControlPage.Visibility = Visibility.Collapsed;
            await _service.StopAsync();
            var panel = new StackPanel { Margin = new Thickness(32), Background = Background };
            var missingBrowser = error is WebView2RuntimeNotFoundException;
            var failure = missingBrowser ? StartupFailure.Create("WEBVIEW_MISSING") : StartupFailure.FromException(error);
            var diagnosticsDirectory = _verificationDirectory is null ? RuntimePayload.UserDirectory : Path.Combine(_verificationDirectory, "localdata", "NikkiSync");
            var log = StartupDiagnostics.Write(diagnosticsDirectory, _startupPhase, failure, error, _runtimeStep);
            panel.Children.Add(new TextBlock { Text = "NikkiSync 暂时无法启动", FontSize = 22, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 18) });
            panel.Children.Add(new TextBlock { Text = failure.Message, TextWrapping = TextWrapping.Wrap });
            System.Windows.Controls.Button? choose = null;
            if (failure.Code == "GAME_NOT_FOUND")
            {
                choose = new System.Windows.Controls.Button { Content = "备选：手动选择安装文件夹", Margin = new Thickness(0, 12, 0, 0), Padding = new Thickness(14, 8, 14, 8) };
                choose.Click += (_, _) =>
                {
                    var dialog = new Microsoft.Win32.OpenFolderDialog { Title = "选择《无限暖暖》游戏或启动器的安装文件夹（也支持 X6Game）" };
                    if (dialog.ShowDialog(this) != true) return;
                    _gameRoot = dialog.FolderName;
                    RetryStartup();
                };
            }
            if (missingBrowser)
            {
                var download = new System.Windows.Controls.Button { Content = "打开 WebView2 官方安装页面", Margin = new Thickness(0, 20, 0, 0), Padding = new Thickness(14, 8, 14, 8) };
                download.Click += (_, _) => Process.Start(new ProcessStartInfo("https://developer.microsoft.com/microsoft-edge/webview2/") { UseShellExecute = true });
                panel.Children.Add(download);
            }
            var retry = new System.Windows.Controls.Button { Content = failure.Code == "GAME_NOT_FOUND" ? "重新自动检测" : "重试启动", Margin = new Thickness(0, 12, 0, 0), Padding = new Thickness(14, 8, 14, 8) };
            retry.Click += (_, _) => { _gameRoot = null; RetryStartup(); };
            panel.Children.Add(retry);
            var updates = new System.Windows.Controls.Button { Content = "检查更新", Margin = new Thickness(0, 12, 0, 0), Padding = new Thickness(14, 8, 14, 8) };
            updates.Click += (_, _) => OpenUpdates();
            panel.Children.Add(updates);
            var exportStartup = new System.Windows.Controls.Button { Name="StartupDiagnosticsExportButton", Content="导出启动诊断包", Margin=new Thickness(0,12,0,0), Padding=new Thickness(14,8,14,8) };
            var exportStatus = new TextBlock { TextWrapping=TextWrapping.Wrap, Margin=new Thickness(0,8,0,0) };
            exportStartup.Click += async (_, _) => await ExportConnectionDiagnosticsAsync((busy,message)=>{exportStartup.IsEnabled=!busy;retry.IsEnabled=!busy;if(choose is not null)choose.IsEnabled=!busy;exportStatus.Text=message;});
            panel.Children.Add(exportStartup);panel.Children.Add(exportStatus);
            if (choose is not null) panel.Children.Add(choose);
            if (log is not null)
            {
                var openLogs = new System.Windows.Controls.Button { Content = "打开日志文件夹", Margin = new Thickness(0, 12, 0, 0), Padding = new Thickness(14, 8, 14, 8) };
                openLogs.Click += (_, _) => Process.Start(new ProcessStartInfo(diagnosticsDirectory) { UseShellExecute = true });
                panel.Children.Add(openLogs);
                panel.Children.Add(new TextBlock { Text = "反馈 startup-diagnostics.log、game-discovery.log、startup-timings.json 和 startup-service-timings.json；日志不包含照片、个人路径、配对码或密钥。", TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 16, 0, 0) });
            }
            else panel.Children.Add(new TextBlock { Text = "日志无法写入，请截取上方错误代码反馈。", Margin = new Thickness(0, 16, 0, 0), TextWrapping = TextWrapping.Wrap });
            MainSurface.Content = panel;
            if (_verificationDirectory is not null)
            {
                await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.Render);
                var surface = (FrameworkElement)Content;
                var snapshot = new System.Windows.Media.Imaging.RenderTargetBitmap(Math.Max(1, (int)surface.ActualWidth), Math.Max(1, (int)surface.ActualHeight), 96, 96, System.Windows.Media.PixelFormats.Pbgra32);
                snapshot.Render(surface);
                var encoder = new System.Windows.Media.Imaging.PngBitmapEncoder();
                encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(snapshot));
                using var image = File.Create(Path.Combine(_verificationDirectory, "startup-error-screen.png"));
                encoder.Save(image);
            }
            _startupCompleted.TrySetResult(false);
        }
        finally{
            _serviceRestartBusy=false;_startupInProgress=false;UpdateNativeRecoveryActions();
            if(NativeRecoveryStatus.Text is "正在准备同步服务…" or "正在重启同步服务…")NativeRecoveryStatus.Text=StartupPanel.Visibility==Visibility.Collapsed?"服务恢复入口始终在此，无需切换页面。":"启动未完成，可导出诊断包反馈。";
        }
    }

    private void RetryStartup()
    {
        if(_diagnosticExportBusy||_startupInProgress||_startupCancellation.IsCancellationRequested)return;
        MainSurface.Content = _startupContent;
        StartupPanel.Visibility = Visibility.Visible;
        OnLoaded(this, new RoutedEventArgs());
    }

    private void RecordStartupTimings(string status) => StartupDiagnostics.WriteTimings(
        _verificationDirectory is null ? RuntimePayload.UserDirectory : Path.Combine(_verificationDirectory, "localdata", "NikkiSync"),
        _startupPhase, status, _startupWatch.Elapsed.TotalMilliseconds, StartupTimings);

    private async Task WaitForDashboardAsync(CancellationToken cancellationToken)
    {
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async void Completed(object? sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_pageGate is null || !_pageGate.IsDashboard(ControlPage.CoreWebView2.Source)) return;
            try
            {
                // Checking DOM readiness works even when the native HWND is hidden.
                // requestAnimationFrame would stall for a hidden/minimized startup.
                var present = e.IsSuccess && await ControlPage.ExecuteScriptAsync("document.readyState === 'complete' && !!document.querySelector('.app-shell main #desktop-title')") == "true";
                cancellationToken.ThrowIfCancellationRequested();
                if (_pageGate.CompleteNavigation(ControlPage.CoreWebView2.Source, e.IsSuccess, present)) ready.TrySetResult();
            }
            catch (Exception error) { ready.TrySetException(error); }
        }
        ControlPage.CoreWebView2.NavigationCompleted += Completed;
        try
        {
            // Source assignment can suppress navigation when a restarted service keeps the same URL.
            ControlPage.CoreWebView2.Navigate(new Uri(_controlOrigin!, "/").AbsoluteUri);
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(30), cancellationToken);
        }
        finally { ControlPage.CoreWebView2.NavigationCompleted -= Completed; }
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (_controlOrigin is null || !Uri.TryCreate(e.Uri, UriKind.Absolute, out var target) || target.GetLeftPart(UriPartial.Authority) != _controlOrigin.GetLeftPart(UriPartial.Authority)) e.Cancel = true;
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (_controlOrigin is null || !Uri.TryCreate(e.Source, UriKind.Absolute, out var source) || source.GetLeftPart(UriPartial.Authority) != _controlOrigin.GetLeftPart(UriPartial.Authority)) return;
        using var message = JsonDocument.Parse(e.WebMessageAsJson);
        if (!message.RootElement.TryGetProperty("type", out var type) || type.ValueKind != JsonValueKind.String) return;
        if(type.GetString() is "startHotspot" or "stopHotspot")_=ChangeHotspotAsync(type.GetString()=="stopHotspot");
        if(type.GetString()=="hotspotSettings")try{Process.Start(new ProcessStartInfo("ms-settings:network-mobilehotspot"){UseShellExecute=true});}catch{}
        if (type.GetString() == "getAutostart")
        {
            ReplyAutostart();
            ReplyPackageInfo();
            _=RefreshNetworkAuthorizationAsync();
            _=RefreshNetworkConflictsAsync();
        }
        if (type.GetString() == "checkUpdates") OpenUpdates();
        if(type.GetString() is "authorizeNetwork" or "revokeNetwork") _=AuthorizeNetworkAsync(type.GetString()=="revokeNetwork");
        if(type.GetString()=="checkNetworkConflicts")_=RefreshNetworkConflictsAsync();
        if(type.GetString()=="exportConnectionDiagnostics")_=ExportConnectionDiagnosticsAsync();
        if(type.GetString()=="sendSupportDiagnostics")_=SendSupportDiagnosticsAsync();
        if(type.GetString()=="restartSyncService")_=RestartSyncServiceAsync();
        if(type.GetString() is "repairNetworkConflicts" or "restoreNetworkConflicts")_=RepairNetworkConflictsAsync(type.GetString()=="restoreNetworkConflicts");
        if(type.GetString() is "chooseExtraScanDirectory" or "chooseSpinningMomoDirectory")ChooseExtraScanDirectory(type.GetString()=="chooseSpinningMomoDirectory");
        if (type.GetString() == "openProjectLink" && message.RootElement.TryGetProperty("project", out var project) && project.ValueKind == JsonValueKind.String
            && DesktopProjectLinks.Resolve(project.GetString()) is { } projectUrl)
        {
            try { Process.Start(new ProcessStartInfo(projectUrl) { UseShellExecute = true }); }
            catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException)
            { System.Windows.MessageBox.Show(this, "请在浏览器中打开：\n" + projectUrl, "项目仓库"); }
        }
        if (type.GetString() == "setAutostart" && message.RootElement.TryGetProperty("enabled", out var enabled) && (enabled.ValueKind is JsonValueKind.True or JsonValueKind.False))
        {
            try
            {
                if (_verificationDirectory is null)
                    _autostart.SetEnabled(enabled.GetBoolean(), Environment.ProcessPath ?? throw new InvalidOperationException());
                _autostartMessage = null;
            }
            catch { _autostartMessage = "未能保存自启动设置，请检查 Windows 启动应用设置后重试。"; }
            ReplyAutostart();
        }
    }

    private void ReplyAutostart()
    {
        var enabled = false;
        try { enabled = _verificationDirectory is null && Environment.ProcessPath is { } path && _autostart.IsEnabledFor(path); }
        catch { _autostartMessage = "暂时无法读取自启动设置，请稍后重试。"; }
        ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "autostart", enabled, message = _autostartMessage }));
    }
    private void UpdateNativeRecoveryActions()
    {
        NativeRestartButton.IsEnabled=!_startupInProgress&&!_serviceRestartBusy&&!_diagnosticExportBusy&&!_startupCancellation.IsCancellationRequested;
        NativeExportButton.IsEnabled=!_diagnosticExportBusy&&!_serviceRestartBusy&&!_startupCancellation.IsCancellationRequested;
    }
    private async void OnNativeRestartClick(object sender,RoutedEventArgs e)=>await RestartSyncServiceAsync();
    private async void OnNativeExportClick(object sender,RoutedEventArgs e)=>await ExportConnectionDiagnosticsAsync();
    private async Task CaptureStoppedServiceAsync()
    {
        var failure=await _service.ReadExitedFailureAsync(_startupCancellation.Token);
        if(failure is not null)StartupDiagnostics.Write(_verificationDirectory is null?RuntimePayload.UserDirectory:Path.Combine(_verificationDirectory,"localdata","NikkiSync"),"service",failure);
    }
    private async Task RestartSyncServiceAsync(IconPackUpdater? iconUpdater = null)
    {
        if(_serviceRestartBusy||_diagnosticExportBusy||_startupCancellation.IsCancellationRequested)return;
        if(_startupInProgress)return;
        _serviceRestartBusy=true;
        NativeRecoveryStatus.Text=iconUpdater is null?"正在重启同步服务…":"正在安装新图标并刷新同步服务…";UpdateNativeRecoveryActions();
        try
        {
            if(iconUpdater is null)await CaptureStoppedServiceAsync();
            _viewPower?.Stop();
            await _service.StopAsync();
            if(iconUpdater is not null)
            {
                try
                {
                    bool activated=await Task.Run(() => iconUpdater.ActivatePrepared(),_startupCancellation.Token);
                    if(activated)_tray.Notify("素材更新完成","新图标已经安装，正在刷新相册。");
                }
                catch(Exception error) when(error is not OperationCanceledException)
                {
                    System.Diagnostics.Debug.WriteLine("Icon update activation failed: "+error.GetType().Name);
                    _tray.Notify("图标更新暂未完成","旧图标仍可使用，下一次启动会自动重试。");
                }
            }
            RetryStartup();
        }
        catch(Exception){
            _serviceRestartBusy=false;UpdateNativeRecoveryActions();NativeRecoveryStatus.Text="服务重启未完成，请导出诊断包反馈。";
            if(!_startupCancellation.IsCancellationRequested)try{ControlPage.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="syncServiceRestart",busy=false,message=NativeRecoveryStatus.Text}));}catch(InvalidOperationException){}
        }
    }
    private async Task ExportConnectionDiagnosticsAsync(Action<bool,string>? feedback=null)
    {
        if(_diagnosticExportBusy||_startupCancellation.IsCancellationRequested)return;
        _diagnosticExportBusy=true;
        UpdateNativeRecoveryActions();
        void Reply(bool busy,string message){
            if(_startupCancellation.IsCancellationRequested)return;
            NativeRecoveryStatus.Text=message;
            feedback?.Invoke(busy,message);
            try{ControlPage.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="connectionDiagnostics",busy,message}));}catch(InvalidOperationException){}
        }
        try
        {
            string destination;
            if(_verificationDirectory is not null)destination=Path.Combine(_verificationDirectory,"ConnectionDiagnostics.zip");
            else
            {
                var dialog=new Microsoft.Win32.SaveFileDialog{FileName="MomoCamera-诊断-"+DateTime.Now.ToString("yyyyMMdd-HHmmss")+".zip",DefaultExt=".zip",AddExtension=true,Filter="诊断压缩包 (*.zip)|*.zip",Title="导出诊断包"};
                if(dialog.ShowDialog(this)!=true){Reply(false,"已取消导出，需要时可再次点击。");return;}
                destination=dialog.FileName;
            }
            Reply(true,"正在检查电脑连接并整理诊断包，请稍候…");
            var data=_verificationDirectory is null?RuntimePayload.UserDirectory:Path.Combine(_verificationDirectory,"localdata","NikkiSync");
            await CaptureStoppedServiceAsync();
            await ConnectionDiagnosticsPackage.ExportAsync(destination,data,_controlOrigin?.Port??_desktopPort,new(DesktopRelease.Version,DesktopRelease.Build,_lastNetworkRepairCode,_lastNetworkRepairOperation,_lastNetworkRepairState,_service.IsChildRunning),new ConnectionDiagnosticsCollector(),_startupCancellation.Token);
            Reply(false,"诊断包已保存。请将压缩包发给开发者，并附问题截图。");
        }
        catch(OperationCanceledException){Reply(false,"导出已取消。");}
        catch(Exception error) when(error is IOException or InvalidDataException or UnauthorizedAccessException or System.ComponentModel.Win32Exception or System.Security.SecurityException){Reply(false,"诊断包未能保存，请换一个可写文件夹重试（DIAG-EXPORT）。");}
        finally{_diagnosticExportBusy=false;UpdateNativeRecoveryActions();}
    }
    private async Task SendSupportDiagnosticsAsync()
    {
        if(_supportSubmitBusy||_startupCancellation.IsCancellationRequested)return;
        void Reply(bool busy,string message)
        {
            if(_startupCancellation.IsCancellationRequested)return;
            try{ControlPage.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="supportDiagnostics",busy,message}));}
            catch(InvalidOperationException){}
        }
        if(_verificationDirectory is not null||SupportGatewayClient.ConfiguredEndpoint() is not { } endpoint)
        {
            Reply(false,"在线反馈暂未开通，可以先导出日志。");
            return;
        }
        _supportSubmitBusy=true;
        Reply(true,"正在整理诊断摘要…");
        try
        {
            var stopped=_service.IsChildRunning==false;
            var report=await Task.Run(()=>ConnectionDiagnosticsPackage.SupportReport(
                RuntimePayload.UserDirectory,DesktopRelease.Version,DesktopRelease.Build,stopped),_startupCancellation.Token);
            if(_startupCancellation.IsCancellationRequested)return;
            string preview=JsonSerializer.Serialize(report,SupportGatewayClient.JsonOptions);
            if(System.Windows.MessageBox.Show(this,"以下内容将发送到项目的私有 CNB 工单。\n\n"+preview+"\n确认发送？",
                "预览诊断日志",MessageBoxButton.YesNo,MessageBoxImage.None,MessageBoxResult.No)!=MessageBoxResult.Yes)
            {
                Reply(false,"已取消发送。");
                return;
            }
            Reply(true,"正在提交诊断…");
            var (issue,receipt)=await SupportGatewayClient.SubmitAsync(endpoint,report,_startupCancellation.Token);
            if(_startupCancellation.IsCancellationRequested)return;
            Reply(false,"已提交工单 #"+issue+"。可在手机上绑定回执码。");
            if(System.Windows.MessageBox.Show(this,"工单 #"+issue+" 已提交。\n\n"+receipt+
                "\n\n复制回执码后，在手机「诊断与反馈 → 绑定电脑反馈」中粘贴。现在复制？",
                "反馈回执",MessageBoxButton.YesNo,MessageBoxImage.None,MessageBoxResult.Yes)==MessageBoxResult.Yes)
            {
                try{System.Windows.Clipboard.SetText(receipt);}
                catch(System.Runtime.InteropServices.ExternalException)
                {
                    System.Windows.MessageBox.Show(this,"请记录回执码：\n"+receipt,"反馈回执");
                }
            }
        }
        catch(Exception error) when(error is IOException or System.Net.Http.HttpRequestException or JsonException or OperationCanceledException)
        {
            Reply(false,"暂时无法发送诊断，可以先导出日志。");
        }
        finally{_supportSubmitBusy=false;}
    }

    private async Task ChangeHotspotAsync(bool stop)
    {
        if(_verificationDirectory is not null){ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="temporaryNetwork",busy=false,message="测试验收模式：不会改变网络。"}));return;}
        ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="temporaryNetwork",busy=true,message="正在请求 Windows 处理热点…"}));
        var result=await _temporaryHotspot.ChangeAsync(stop);
        if(!_startupCancellation.IsCancellationRequested)ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="temporaryNetwork",busy=false,message=result.Message,credentials=result.Credentials}));
    }
    private void ChooseExtraScanDirectory(bool spinningMomo)
    {
        if(_verificationDirectory is not null||_extraFolderPickerOpen)return;
        _extraFolderPickerOpen=true;
        try
        {
            var dialog=new Microsoft.Win32.OpenFolderDialog{Title=spinningMomo?"选择“旋转吧大喵 → 设置 → 输出目录”中配置的照片文件夹":"选择要加入共享相册的照片文件夹（随后可预览并确认）"};
            var spinning=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyVideos),"SpinningMomo");
            if(spinningMomo&&Directory.Exists(spinning))dialog.InitialDirectory=spinning;
            if(dialog.ShowDialog(this)!=true)return;
            ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="extraScanDirectorySelected",path=dialog.FolderName,source=spinningMomo?"spinning_momo":(string?)null}));
        }
        catch(Exception){ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="extraScanDirectoryError",message="无法打开文件夹选择器，请关闭其他选择窗口后重试。"}));}
        finally{_extraFolderPickerOpen=false;}
    }
    private void ReplyNetworkAuthorization(bool busy,string message) => ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {type="networkAuthorization",busy,message,authorized=_networkRuleAuthorized,canRevoke=_networkRuleOwned}));

    private async Task<(NetworkAuthorizationPlan Plan, string Host, bool IncludeMiniProgram)> GetNetworkConflictTargetAsync()
    {
        if(_runtimeDirectory is null || _controlOrigin is null) throw new InvalidOperationException();
        using var http=new System.Net.Http.HttpClient(new System.Net.Http.HttpClientHandler{UseProxy=false,AllowAutoRedirect=false}){Timeout=TimeSpan.FromSeconds(3)};
        using var status=JsonDocument.Parse(await http.GetStringAsync(new Uri(_controlOrigin,"/api/status")));
        if(status.RootElement.GetProperty("service").GetString()!="ready") throw new InvalidOperationException();
        var appPort = status.RootElement.GetProperty("port").GetInt32();
        var includeMiniProgram = false;
        if (status.RootElement.TryGetProperty("miniProgramPort", out var miniProgram))
        {
            if (!miniProgram.TryGetInt32(out var port) || (port != appPort && port != NetworkAuthorizationPlan.MiniProgramPort(appPort)))
                throw new InvalidDataException("Unexpected Mini Program port.");
            includeMiniProgram = port != appPort;
        }
        return (NetworkAuthorizationPlan.Create(Path.Combine(_runtimeDirectory, "runtime", "NikkiSync-PC-service.exe"), appPort),
            status.RootElement.GetProperty("host").GetString() ?? "", includeMiniProgram);
    }

    private async Task RefreshNetworkAuthorizationAsync(string? feedback = null)
    {
        if(_verificationDirectory is not null || _networkAuthorizationBusy) return;
        var revision=_networkAuthorizationRevision;
        try
        {
            var target = await GetNetworkConflictTargetAsync();
            var state = await Task.Run(() =>
            {
                var app = NetworkAuthorization.ReadRulePresence(target.Plan);
                var mini = target.IncludeMiniProgram ? NetworkAuthorization.ReadRulePresence(target.Plan.ForMiniProgram()) : null;
                return (Owned: app?.Owned == true || mini?.Owned == true,
                    Authorized: app is { Owned: true, Matches: true } &&
                        (!target.IncludeMiniProgram || mini is { Owned: true, Matches: true }));
            });
            if(_startupCancellation.IsCancellationRequested || _networkAuthorizationBusy || revision!=_networkAuthorizationRevision) return;
            _networkRuleOwned=state.Owned;
            _networkRuleAuthorized=state.Authorized;
            ReplyNetworkAuthorization(false,feedback ?? (_networkRuleAuthorized
                ?"已检测到本助手添加的本地网络权限。若仍连接失败，请反馈诊断报告；已有权限不等于网络必然可达。"
                :"这是可选的连接排障功能，已能正常连接时无需操作。连接失败时可点击授权本地网络访问。"));
        }
        catch
        {
            if(!_startupCancellation.IsCancellationRequested && !_networkAuthorizationBusy && revision==_networkAuthorizationRevision)
                ReplyNetworkAuthorization(false,feedback ?? "暂时无法读取网络授权状态。已正常连接时无需操作；连接失败时仍可点击尝试授权。");
        }
    }

    private async Task AuthorizeNetworkAsync(bool remove)
    {
        if(_networkAuthorizationBusy) return;
        if(_verificationDirectory is not null) { ReplyNetworkAuthorization(false,"测试验收模式不修改网络权限。");return; }
        if(_runtimeDirectory is null || _controlOrigin is null) return;
        _networkAuthorizationBusy=true;
        _networkAuthorizationRevision++;
        ReplyNetworkAuthorization(true,remove?"正在撤销当前服务的授权，如出现 Windows 提示请选择“是”…":"正在设置本地网络权限，如出现 Windows 提示请选择“是”…");
        var feedback="网络授权未完成，请重试。";
        var stage="STATUS";
        try
        {
            var target = await GetNetworkConflictTargetAsync();
            stage="LAUNCH";
            using var helper=Process.Start(NetworkAuthorization.CreateElevationStartInfo(Environment.ProcessPath ?? throw new InvalidOperationException(),
                target.Plan, remove, target.IncludeMiniProgram))
                ?? throw new InvalidOperationException();
            stage="WAIT";
            await helper.WaitForExitAsync();
            feedback=NetworkAuthorization.ResultMessage(helper.ExitCode);
            if(helper.ExitCode is 0 or 8) _networkRuleAuthorized=_networkRuleOwned=true;
            if(helper.ExitCode==9) _networkRuleAuthorized=_networkRuleOwned=false;
        }
        catch(System.ComponentModel.Win32Exception error) when(error.NativeErrorCode==1223)
        { feedback="已取消 Windows 授权，网络权限未修改。需要时可再次点击。"; }
        catch { feedback=$"网络授权未完成（NET-AUTH-{stage}）。请确认助手仍在运行，并反馈此代码和诊断报告。"; }
        finally
        {
            _networkAuthorizationBusy=false;
            if(!_startupCancellation.IsCancellationRequested) await RefreshNetworkAuthorizationAsync(feedback);
            _=RefreshNetworkConflictsAsync();
        }
    }
    private void ReplyNetworkConflicts(bool busy,string message,bool canRepair=true)=>ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="networkConflicts",busy,message,canRepair}));
    private async Task RefreshNetworkConflictsAsync(string prefix="")
    {
        if(_networkAuthorizationBusy||_startupCancellation.IsCancellationRequested)return;
        if(_verificationDirectory is not null){ReplyNetworkConflicts(false,"测试验收模式不修改网络权限。");return;}
        var revision=_networkAuthorizationRevision;
        try
        {
            var target=await GetNetworkConflictTargetAsync();
            var state=await Task.Run(()=>WindowsNetworkConflict.Inspect(target.Plan,target.Host,target.IncludeMiniProgram));
            if(_networkAuthorizationBusy||revision!=_networkAuthorizationRevision||_startupCancellation.IsCancellationRequested)return;
            var profile=state.Profile switch{2=>"专用",4=>"公用",1=>"域网络",_=>"未知"};
            var ports = target.IncludeMiniProgram
                ? $"（安卓 App {target.Plan.Port}、微信小程序 {NetworkAuthorizationPlan.MiniProgramPort(target.Plan.Port)}）"
                : "";
            var text=state.Profile is 2 or 4?$"当前连接使用{profile}网络{ports}。检测到 {state.Conflicts} 条当前后台的冲突阻止，其中 {state.Repairable} 条可自动处理。":"无法确认当前连接的网络类型，或这是受管理的域网络；未修改规则，请重新检查或反馈诊断报告。";
            if(state.Profile is 2 or 4&&!state.PolicyAllowsChange)text+=" 电脑安全策略限制修改，请联系管理员。";
            ReplyNetworkConflicts(false,prefix+(prefix.Length>0?" ":"")+text,state.Profile is 2 or 4&&state.PolicyAllowsChange);
        }
        catch{if(!_startupCancellation.IsCancellationRequested&&!_networkAuthorizationBusy&&revision==_networkAuthorizationRevision)ReplyNetworkConflicts(false,prefix+" 暂时无法读取冲突规则，可重新检查或反馈诊断报告。",true);}
    }
    private async Task RepairNetworkConflictsAsync(bool restore)
    {
        if(_networkAuthorizationBusy)return;
        if(_verificationDirectory is not null){ReplyNetworkConflicts(false,"测试验收模式不修改网络权限。");return;}
        _networkAuthorizationBusy=true;_networkAuthorizationRevision++;
        _lastNetworkRepairOperation=restore?"restore":"repair";_lastNetworkRepairCode=null;_lastNetworkRepairState="running";
        ReplyNetworkAuthorization(true,"正在处理连接权限，如出现 Windows 提示请选择“是”…");
        ReplyNetworkConflicts(true,restore?"正在恢复本次修复前的规则…":"正在检查并处理当前连接的冲突，如出现 Windows 提示请选择“是”…");
        string feedback;
        try
        {
            var target=await GetNetworkConflictTargetAsync();
            using var helper=Process.Start(WindowsNetworkConflict.Elevation(Environment.ProcessPath??throw new InvalidOperationException(),
                target.Plan, target.Host, restore, target.IncludeMiniProgram))??throw new InvalidOperationException();
            await helper.WaitForExitAsync();_lastNetworkRepairCode=helper.ExitCode;_lastNetworkRepairState="completed";feedback=WindowsNetworkConflict.ResultMessage(helper.ExitCode);
        }
        catch(System.ComponentModel.Win32Exception error) when(error.NativeErrorCode==1223){_lastNetworkRepairState="cancelled";_lastNetworkRepairCode=1223;feedback="已取消 Windows 授权，冲突规则未修改。需要时可再次点击。";}
        catch{_lastNetworkRepairState="launch-failed";feedback="连接权限处理未完成，请重试并反馈 NET-REPAIR-LAUNCH。";}
        finally{_networkAuthorizationBusy=false;}
        if(!_startupCancellation.IsCancellationRequested){await RefreshNetworkAuthorizationAsync();await RefreshNetworkConflictsAsync(feedback);}
    }
    private void ReplyPackageInfo() => ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {
        type = "packageInfo", version = DesktopRelease.Version, build = DesktopRelease.Build,
        availableUpdateVersion = _availableUpdate?.Manifest.Version, availableUpdateBuild = _availableUpdate?.Manifest.Build
    }));

    private void OnClosing(object? sender, System.ComponentModel.CancelEventArgs e)
    {
        _lifecycle.OnWindowClosing();
        if (_lifecycle.HideWindow) { e.Cancel = true; Hide(); }
    }

    public async Task ExitAsync()
    {
        await _temporaryHotspot.ChangeAsync(true);
        _lifecycle.OnExplicitExit();
        _startupCancellation.Cancel();
        _startupTimer.Stop();
        _viewPower?.Stop();
        _tray.Dispose();
        await _service.StopAsync();
        _health.Dispose();
        ControlPage.Dispose();
        System.Windows.Application.Current.Shutdown();
    }

    private void OpenUpdates()
    {
        if (_updateWindow is not null) { _updateWindow.Activate(); return; }
        _updateWindow = new UpdateWindow(this, _availableUpdate);
        _updateWindow.Closed += (_, _) => _updateWindow = null;
        _updateWindow.Show();
    }

    internal string? UpdatePatchTool => _runtimeDirectory is null ? null : Path.Combine(_runtimeDirectory, "runtime", "tools", "xdelta3.exe");

    private async Task CheckIconUpdatesQuietlyAsync()
    {
        try
        {
            using var http = new UpdateHttp();
            var updater = new IconPackUpdater(RuntimePayload.UserDirectory, DesktopRelease.ReadPublicKey(),
                (url, limit, token) => http.GetBytesAsync(new Uri(url), limit, token));
            bool ready = await Task.Run(() => updater.CheckWithRetryAsync(DesktopRelease.DefaultIconCatalogUrl, _startupCancellation.Token), _startupCancellation.Token);
            if (ready && !_startupCancellation.IsCancellationRequested)
            {
                while ((_serviceRestartBusy || _diagnosticExportBusy || _startupInProgress)
                    && !_startupCancellation.IsCancellationRequested)
                    await Task.Delay(500, _startupCancellation.Token);
                if (!_startupCancellation.IsCancellationRequested)
                    await RestartSyncServiceAsync(updater);
            }
        }
        catch (Exception error) { System.Diagnostics.Debug.WriteLine("Icon update check failed: " + error.GetType().Name); }
    }

    private async Task CheckForUpdatesQuietlyAsync()
    {
        for (var attempt = 0; attempt < 3 && !_startupCancellation.IsCancellationRequested; attempt++)
        {
            try
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_startupCancellation.Token);
                timeout.CancelAfter(TimeSpan.FromSeconds(35));
                using var http = new UpdateHttp();
                _availableUpdate = await new DesktopUpdateSource(http, DesktopRelease.CreateVerifier(), DesktopRelease.Build)
                    .CheckConfiguredAsync(UpdateWindow.ReadSource(), timeout.Token);
                if (!_startupCancellation.IsCancellationRequested) ReplyPackageInfo();
                if (!_autoProgramUpdates || _availableUpdate is null || UpdateInstaller.HasFailedAutomaticBuild(_availableUpdate.Manifest.Build)) return;
                string candidate;
                using (var downloadTimeout = CancellationTokenSource.CreateLinkedTokenSource(_startupCancellation.Token))
                {
                    downloadTimeout.CancelAfter(TimeSpan.FromMinutes(30));
                    candidate = await new UpdateDownloader(http, DesktopRelease.UpdateRoot, patchTool: UpdatePatchTool)
                        .DownloadAsync(_availableUpdate, null, downloadTimeout.Token);
                }
                while ((_startupInProgress || _serviceRestartBusy || _diagnosticExportBusy || _supportSubmitBusy || _updateWindow is not null)
                    && !_startupCancellation.IsCancellationRequested)
                    await Task.Delay(500, _startupCancellation.Token);
                _startupCancellation.Token.ThrowIfCancellationRequested();
                using var helper = UpdateInstaller.LaunchHelper(candidate, automatic: true);
                await ExitAsync();
                return;
            }
            catch (OperationCanceledException) when (_startupCancellation.IsCancellationRequested) { return; }
            catch (Exception error) when (error is HttpRequestException or IOException or TaskCanceledException)
            {
                System.Diagnostics.Debug.WriteLine("Desktop update retry: " + error.GetType().Name);
                if (attempt == 2) return;
                try { await Task.Delay(TimeSpan.FromSeconds(attempt == 0 ? 5 : 20), _startupCancellation.Token); }
                catch (OperationCanceledException) { return; }
            }
            catch (Exception error)
            {
                System.Diagnostics.Debug.WriteLine("Desktop update check failed: " + error.GetType().Name);
                return;
            }
        }
    }

    private Task UpdateViewPowerAsync() => _viewPower?.SetActiveAsync(IsVisible && WindowState != WindowState.Minimized) ?? Task.CompletedTask;

    // Only the existing isolated startup-verification mode calls this. No external links or updates
    // are opened: exercise the delivered WebView page and native version-message bridge, then capture it.
    public async Task<bool> VerifyAboutAsync()
    {
        if (_verificationDirectory is null || _controlOrigin is null) return false;
        ReplyPackageInfo();
        for (var attempt = 0; attempt < 40; attempt++)
        {
            var json = await ControlPage.CoreWebView2.ExecuteScriptAsync(@"(()=>{
                document.querySelector('[data-view=about]')?.click();
                return {title:document.querySelector('#desktop-title')?.textContent,
                    visible:document.querySelector('[data-page=about]')?.hidden===false,
                    version:document.querySelector('#desktop-version')?.textContent,
                    updateEnabled:document.querySelector('#check-updates')?.disabled===false,
                    diagnosticsEnabled:document.querySelector('#about-export-diagnostics')?.disabled===false,
                    feedbackEnabled:document.querySelector('#send-support-diagnostics')?.disabled===false,
                    repositories:[...document.querySelectorAll('[data-project]')].map(link=>link.href)};
            })()");
            using var state = JsonDocument.Parse(json);
            var value = state.RootElement;
            if (value.ValueKind == JsonValueKind.Object && value.TryGetProperty("version", out var version)
                && version.GetString() is { } label && label.Contains(DesktopRelease.Version) && label.Contains(DesktopRelease.Build.ToString()))
            {
                File.WriteAllText(Path.Combine(_verificationDirectory, "about-verification.json"), json);
                var links = value.GetProperty("repositories").EnumerateArray().Select(link => link.GetString()).ToHashSet();
                var ok = value.GetProperty("title").GetString() == "关于" && value.GetProperty("visible").GetBoolean()
                    && value.GetProperty("updateEnabled").GetBoolean()
                    && value.GetProperty("diagnosticsEnabled").GetBoolean() && value.GetProperty("feedbackEnabled").GetBoolean()
                    && new[] { "momo", "nikkiGallery", "nikkiAlbums", "meowStarMap", "nuan5", "gongeo", "releases", "downloads", "quark", "androidDirect" }.All(name => links.Contains(DesktopProjectLinks.Resolve(name)));
                await Task.Delay(150);
                using var image = File.Create(Path.Combine(_verificationDirectory, "about-screen.png"));
                await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, image);
                return ok;
            }
            await Task.Delay(50);
        }
        return false;
    }

    public async Task<bool> VerifyFirstUseGuideAsync()
    {
        if(_verificationDirectory is null)return false;
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=connect]').click();document.querySelector('#android-first-pairing')?.setAttribute('hidden','');document.querySelector('#android-paired').hidden=false;window.scrollTo(0,0);");
        var home=await ControlPage.CoreWebView2.ExecuteScriptAsync(@"(()=>({
            guideVisible:document.querySelector('#first-use-title')?.getClientRects().length>0,
            wechatReady:document.body.dataset.wechatEnabled==='true'
                ? document.querySelector('#wechat-start')?.getClientRects().length>0&&document.querySelector('#wechat-modal')?.hidden===true&&typeof document.querySelector('#wechat-start')?.onclick==='function'
                : !document.querySelector('#wechat-start')&&!document.querySelector('#wechat-modal'),
            downloadVisible:document.querySelector('#android-direct-download')?.getClientRects().length>0,
            entryCodeReady:document.body.dataset.wechatEnabled!=='true'||(document.querySelector('#wechat-entry-code')?.open===true&&document.querySelector('#wechat-entry-image')?.naturalWidth===800),
            helpCollapsed:document.querySelector('.first-use-guide')?.open===false,
            noHorizontalOverflow:document.documentElement.scrollWidth<=window.innerWidth
        }))()");
        using var homeState=JsonDocument.Parse(home);
        if(homeState.RootElement.EnumerateObject().Any(item=>item.Value.ValueKind!=JsonValueKind.True))return false;
        using(var image=File.Create(Path.Combine(_verificationDirectory,"first-use-home-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
        var shortcuts=await ControlPage.CoreWebView2.ExecuteScriptAsync(@"(()=>{
            document.querySelector('#first-use-title').click();
            const helpExpanded=document.querySelector('.first-use-guide').open&&['#open-network-settings','#open-scan-settings'].every(selector=>document.querySelector(selector).getBoundingClientRect().height>=40);
            document.querySelector('#open-network-settings').click();
            const networkOpened=!document.querySelector('[data-page=settings]').hidden&&document.querySelector('#authorize-network').getClientRects().length>0;
            document.querySelector('[data-view=connect]').click();document.querySelector('#open-scan-settings').click();
            const scanOpened=!document.querySelector('[data-page=settings]').hidden&&!document.querySelector('#scan-directory-guide').hidden;
            document.querySelector('#scan-directory-help').click();const collapsed=document.querySelector('#scan-directory-guide').hidden;
            document.querySelector('#scan-directory-help').click();const expanded=!document.querySelector('#scan-directory-guide').hidden&&document.querySelector('#scan-directory-help').getAttribute('aria-expanded')==='true';
            document.querySelector('#extra-scan-section').scrollIntoView({block:'start'});
            return {helpExpanded,networkOpened,scanOpened,collapsed,expanded};
        })()");
        File.WriteAllText(Path.Combine(_verificationDirectory,"first-use-guide-verification.json"),"{\"home\":"+home+",\"shortcuts\":"+shortcuts+"}");
        using(var image=File.Create(Path.Combine(_verificationDirectory,"directory-guide-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
        using var shortcutState=JsonDocument.Parse(shortcuts);
        if(!shortcutState.RootElement.EnumerateObject().All(item=>item.Value.ValueKind==JsonValueKind.True))return false;
        var selfCheck=await ControlPage.CoreWebView2.ExecuteScriptAsync(@"(() => {
            document.querySelector('[data-view=connect]').click();
            const panel=document.querySelector('.self-check');panel.open=true;panel.scrollIntoView({block:'start'});
            return {expanded:panel.open,network:document.querySelector('#connection-self-check')?.textContent.length>0,
                metadata:document.querySelector('#metadata-self-check')?.textContent.length>0,
                actions:['#self-check-network-settings','#self-check-scan-settings'].every(id=>document.querySelector(id)?.getClientRects().length>0),
                noHorizontalOverflow:document.documentElement.scrollWidth<=window.innerWidth};
        })()");
        File.WriteAllText(Path.Combine(_verificationDirectory,"self-check-verification.json"),selfCheck);
        using(var image=File.Create(Path.Combine(_verificationDirectory,"self-check-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
        using var selfCheckState=JsonDocument.Parse(selfCheck);
        return selfCheckState.RootElement.EnumerateObject().All(item=>item.Value.ValueKind==JsonValueKind.True);
    }

    public async Task<bool> VerifyNetworkAuthorizationAsync()
    {
        if(_verificationDirectory is null) return false;
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=settings]').click();document.querySelector('#authorize-network').click();document.querySelector('#authorize-network').scrollIntoView({block:'center'});");
        for(var attempt=0;attempt<40;attempt++)
        {
            var json=await ControlPage.CoreWebView2.ExecuteScriptAsync(@"(()=>({
                text:document.querySelector('#network-authorization-note')?.textContent,
                enabled:document.querySelector('#authorize-network')?.disabled===false,
                revokeEnabled:document.querySelector('#revoke-network')?.disabled===false
            }))()");
            using var state=JsonDocument.Parse(json);
            if(state.RootElement.GetProperty("text").GetString()?.Contains("测试验收模式")==true)
            {
                File.WriteAllText(Path.Combine(_verificationDirectory,"network-authorization-verification.json"),json);
                using var image=File.Create(Path.Combine(_verificationDirectory,"network-authorization-screen.png"));
                await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
                var originalOk=state.RootElement.GetProperty("enabled").GetBoolean() && !state.RootElement.GetProperty("revokeEnabled").GetBoolean();
                var conflictResults=new List<object>();
                foreach(var id in new[]{"check-network-conflicts","repair-network-conflicts","restore-network-conflicts"})
                {
                    await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#network-conflict-note').textContent='';document.querySelector('#"+id+"').click();");
                    var received=false;
                    for(var poll=0;poll<40;poll++)
                    {
                        if(await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#network-conflict-note').textContent.includes('测试验收模式')")=="true"){received=true;break;}
                        await Task.Delay(50);
                    }
                    conflictResults.Add(new{id,received});if(!received)return false;
                }
                File.WriteAllText(Path.Combine(_verificationDirectory,"network-conflict-verification.json"),JsonSerializer.Serialize(new{nativeBridge=true,noRuleWrites=true,actions=conflictResults}));
                await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#repair-network-conflicts').scrollIntoView({block:'center'});");
                using(var conflictImage=File.Create(Path.Combine(_verificationDirectory,"network-conflict-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,conflictImage);
                return originalOk;
            }
            await Task.Delay(50);
        }
        return false;
    }

    public async Task<bool> VerifyExtraScanDirectoriesAsync()
    {
        if(_verificationDirectory is null)return false;
        var directory=Path.Combine(_verificationDirectory,"extra-photo-fixture");Directory.CreateDirectory(directory);
        var photo=Path.Combine(directory,"External.png");
        File.WriteAllBytes(photo,Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="));
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=settings]').click();");
        ControlPage.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{type="extraScanDirectorySelected",path=directory}));
        async Task<bool> UntilAsync(string expression)
        {
            for(var attempt=0;attempt<160;attempt++){if(await ControlPage.CoreWebView2.ExecuteScriptAsync(expression)=="true")return true;await Task.Delay(50);}return false;
        }
        if(!await UntilAsync("document.querySelector('#scan-directory-preview').hidden===false"))return false;
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#confirm-scan-directory').click();");
        if(!await UntilAsync("document.querySelector('#scan-directory-preview').hidden===true && document.querySelector('#scan-directory-list').textContent.includes('extra-photo-fixture')"))return false;
        await ControlPage.CoreWebView2.ExecuteScriptAsync("if(document.querySelector('#sync-account-content').hidden)document.querySelector('#sync-account-toggle').click();document.querySelector('#scan-directory-list button[data-action=mark-spinning-momo]').click();");
        var sourceMarked=await UntilAsync("document.querySelector('#scan-directory-list').textContent.includes('取消旋转吧大喵标记')");
        var sourceCardVisible=await UntilAsync("document.querySelector('#sync-account-list').textContent.includes('旋转吧大喵')");
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#extra-scan-section').scrollIntoView({block:'start'});");
        using(var image=File.Create(Path.Combine(_verificationDirectory,"extra-scan-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#scan-directory-list button[data-action=remove-scan-directory]').click();document.querySelector('#scan-directory-list button[data-action=remove-scan-directory]').click();");
        var removed=await UntilAsync("!document.querySelector('#scan-directory-list').textContent.includes('extra-photo-fixture')");
        File.WriteAllText(Path.Combine(_verificationDirectory,"extra-scan-verification.json"),JsonSerializer.Serialize(new{previewConfirmed=true,added=true,sourceMarked,sourceCardVisible,removed,originalPreserved=File.Exists(photo),privateFixture=true}));
        return sourceMarked&&sourceCardVisible&&removed&&File.Exists(photo);
    }

    public async Task<bool> VerifyStartupFailureDiagnosticsAsync()
    {
        if(_verificationDirectory is null||MainSurface.Content is not StackPanel panel)return false;
        if(!NativeExportButton.IsVisible||!NativeRestartButton.IsVisible)return false;
        var button=panel.Children.OfType<System.Windows.Controls.Button>().SingleOrDefault(item=>item.Name=="StartupDiagnosticsExportButton");
        if(button is null)return false;
        button.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Button.ClickEvent));
        var watch=Stopwatch.StartNew();var file=Path.Combine(_verificationDirectory,"ConnectionDiagnostics.zip");
        while(watch.Elapsed<TimeSpan.FromSeconds(60)&&_diagnosticExportBusy)await Task.Delay(200);
        return File.Exists(file)&&button.IsEnabled&&NativeExportButton.IsEnabled;
    }


    public async Task<bool> VerifyServiceLossAsync()
    {
        if(_verificationDirectory is null||_runtimeDirectory is null)return false;
        var expected=Path.GetFullPath(Path.Combine(_runtimeDirectory,"runtime","NikkiSync-PC-service.exe"));
        if(!expected.StartsWith(Path.GetFullPath(_verificationDirectory)+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))return false;
        if(!NativeRecoveryPanel.IsVisible||!NativeRestartButton.IsVisible||!NativeExportButton.IsVisible||!NativeRestartButton.IsEnabled)return false;
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=settings]').click();");
        ControlPage.Visibility=Visibility.Collapsed;
        // Only this isolated verification checkout's backend can match this private runtime path.
        Process? owned=null;
        foreach(var process in Process.GetProcessesByName("NikkiSync-PC-service")){
            try{if(string.Equals(process.MainModule?.FileName,expected,StringComparison.OrdinalIgnoreCase)){if(owned is not null){owned.Dispose();process.Dispose();return false;}owned=process;continue;}}
            catch(System.ComponentModel.Win32Exception){}
            process.Dispose();
        }
        if(owned is null)return false;
        using(owned){owned.Kill();await owned.WaitForExitAsync();}
        if(_service.IsChildRunning!=false||!NativeExportButton.IsVisible||!NativeRestartButton.IsVisible)return false;
        var oldWidth=Width;var oldHeight=Height;Width=600;Height=600;UpdateLayout();
        NativeRecoveryStatus.Text="模拟后台失联：网页不可用，底部按钮仍可操作。";
        await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.Render);
        var surface=(FrameworkElement)Content;
        bool inside(System.Windows.Controls.Button button){var bounds=button.TransformToAncestor(surface).TransformBounds(new Rect(button.RenderSize));return bounds.Left>=0&&bounds.Top>=0&&bounds.Right<=surface.ActualWidth+1&&bounds.Bottom<=surface.ActualHeight+1;}
        var minWindowControlsVisible=inside(NativeRestartButton)&&inside(NativeExportButton);
        var image=new System.Windows.Media.Imaging.RenderTargetBitmap((int)surface.ActualWidth,(int)surface.ActualHeight,96,96,System.Windows.Media.PixelFormats.Pbgra32);image.Render(surface);
        var encoder=new System.Windows.Media.Imaging.PngBitmapEncoder();encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(image));
        using(var file=File.Create(Path.Combine(_verificationDirectory,"native-recovery-offline.png")))encoder.Save(file);
        Width=oldWidth;Height=oldHeight;UpdateLayout();if(!minWindowControlsVisible)return false;
        var watch=Stopwatch.StartNew();
        var oldZip=Path.Combine(_verificationDirectory,"ConnectionDiagnostics.zip");if(File.Exists(oldZip))File.Delete(oldZip);
        NativeExportButton.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Button.ClickEvent));
        while(watch.Elapsed<TimeSpan.FromSeconds(60)&&(_diagnosticExportBusy||!File.Exists(oldZip)))await Task.Delay(100);
        if(!File.Exists(oldZip)||_diagnosticExportBusy)return false;
        var log=Path.Combine(_verificationDirectory,"localdata","NikkiSync","startup-diagnostics.log");
        if(!File.Exists(log))return false;
        using var error=JsonDocument.Parse(await File.ReadAllTextAsync(log));
        if(!error.RootElement.TryGetProperty("exitCode",out var exit)||exit.ValueKind!=JsonValueKind.Number)return false;
        NativeRestartButton.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Button.ClickEvent));
        watch.Restart();while(watch.Elapsed<TimeSpan.FromSeconds(45)){
            await Task.Delay(200);
            if(!_serviceRestartBusy&&StartupPanel.Visibility==Visibility.Collapsed&&await _health.IsReadyAsync(new Uri(_controlOrigin!,"/api/status"),CancellationToken.None)){
                File.WriteAllText(Path.Combine(_verificationDirectory,"service-loss-verification.json"),JsonSerializer.Serialize(new{offlineStateVerified=true,nativeControlsVisible=true,nativeExportWhileWebViewHidden=true,minWindowControlsVisible,nativeRestartUsed=true,postReadyExitLogged=true,restartedWithoutReset=true,exitCode=exit.GetInt32()}));
                return true;
            }
        }
        return false;
    }
    public async Task<bool> VerifyConnectionDiagnosticsAsync()
    {
        if(_verificationDirectory is null)return false;
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=connect]').click();document.querySelector('#renew').click();");
        await Task.Delay(500);
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#pairing-export-diagnostics').click();");
        var watch=Stopwatch.StartNew();var path=Path.Combine(_verificationDirectory,"ConnectionDiagnostics.zip");
        while(watch.Elapsed<TimeSpan.FromSeconds(60)&&!File.Exists(path))await Task.Delay(200);
        if(!File.Exists(path))return false;
        using var zip=System.IO.Compression.ZipFile.OpenRead(path);
        var names=zip.Entries.Select(entry=>entry.FullName).ToArray();
        var hasReport=names.Contains("ConnectionReport.txt");var hasSummary=names.Contains("DiagnosticSummary.json");
        var allowed=names.All(name=>name is "ConnectionReport.txt" or "DiagnosticSummary.json" or "反馈说明.txt"||new[]{"startup-timings.json","startup-service-timings.json","startup-error.log","startup-diagnostics.log","game-discovery.log","scan-status.json"}.Any(log=>name=="logs/"+log));
        File.WriteAllText(Path.Combine(_verificationDirectory,"connection-diagnostics-verification.json"),JsonSerializer.Serialize(new{hasReport,hasSummary,allowlistedEntries=allowed,actualNativeExport=true,privateFixture=true}));
        using(var image=File.Create(Path.Combine(_verificationDirectory,"connection-diagnostics-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#close').click();");
        return hasReport&&hasSummary&&allowed;
    }

    public async Task<bool> VerifyOrganizerAsync()
    {
        if(_verificationDirectory is null)return false;
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=settings]').click();document.querySelector('#start-hotspot').click();document.querySelector('#temporary-network').scrollIntoView({block:'start'});");
        bool bridge=false;
        for(int i=0;i<60;i++){if(await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#hotspot-note').textContent.includes('测试验收模式')")=="true"){bridge=true;break;}await Task.Delay(50);}
        using(var image=File.Create(Path.Combine(_verificationDirectory,"temporary-network-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
        // UI-only synthetic row. The actual authorization and filesystem roundtrip have separate integration tests.
        await ControlPage.CoreWebView2.ExecuteScriptAsync("""
        window.__organizerOriginalFetch=window.fetch;
        window.__organizerFixture=Array.from({length:10},(_,index)=>({id:'synthetic-organizer-preview-'+index,assetId:'asset_fixture',state:['pending','pending','confirming','confirming','recycled','failed','queued','checking','executing','preparing'][index],online:index%2===0,message:index===5?'示例：部分处理，请检查电脑回收站':index>=6?'正在处理，结果自动更新':'等待电脑确认',count:2,files:[{name:index===4?'已回收照片占位.jpeg':'暖暖照片_cover.jpeg',folder:'Videos',size:1048576},{name:'暖暖照片.mp4',folder:'Videos',size:5242880}]}));
        window.fetch=(url,options)=>{
          if(url==='/api/organizer')return Promise.resolve(new Response(JSON.stringify({items:window.__organizerFixture}),{status:200}));
          if(url==='/api/organizer/approve-many'){
            window.__organizerBulkIds=JSON.parse(options.body).ids;
            window.__organizerFixture=window.__organizerFixture.map(item=>window.__organizerBulkIds.includes(item.id)?{...item,state:'recycled'}:item);
            return Promise.resolve(new Response(JSON.stringify({items:window.__organizerFixture,approved:window.__organizerBulkIds.length,skipped:0}),{status:200}));
          }
          return url.startsWith('/api/organizer/preview?')?window.__organizerOriginalFetch('/brand.png'):window.__organizerOriginalFetch(url,options);
        };
        """);
        bool rendered=false;
        for(int i=0;i<160;i++){if(await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#organizer-list').textContent.includes('暖暖照片_cover.jpeg')")=="true"){rendered=true;break;}await Task.Delay(50);}
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('[data-view=connect]').click();window.scrollTo(0,0);");
        using(var home=File.Create(Path.Combine(_verificationDirectory,"organizer-home-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,home);
        await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#open-organizer').click();window.scrollTo(0,0);");
        bool previews=false;
        for(int i=0;i<100;i++){if(await ControlPage.CoreWebView2.ExecuteScriptAsync("Array.from(document.querySelectorAll('.organizer-picture img')).filter(image=>image.complete&&image.naturalWidth>0).length>=3")=="true"){previews=true;break;}await Task.Delay(50);}
        using(var image=File.Create(Path.Combine(_verificationDirectory,"organizer-screen.png")))await ControlPage.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,image);
        bool guidance=await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#organizer-list').textContent.includes('等待手机连接')&&document.querySelector('#organizer-list').textContent.includes('等待手机重新连接')&&document.querySelector('#organizer-approve-all').textContent.includes('1 张')&&!document.querySelector('#organizer-list').textContent.includes('已回收照片占位')&&document.querySelectorAll('.organizer-tile').length===8")=="true";
        bool progress=await ControlPage.CoreWebView2.ExecuteScriptAsync("document.querySelector('#organizer-list').textContent.includes('正在核对关联文件')&&document.querySelector('#organizer-list').textContent.includes('正在移入回收站')&&document.querySelector('#organizer-note').textContent.includes('3 张正在核对或移入回收站')")=="true";
        // Explicit verification mode only: approve synthetic DOM rows through a mocked endpoint; never touch the real queue.
        await ControlPage.CoreWebView2.ExecuteScriptAsync("window.__organizerFixture=window.__organizerFixture.map(item=>item.state==='preparing'?{...item,state:'pending'}:item);");
        bool prepared=false;
        for(int i=0;i<130;i++){if(await ControlPage.CoreWebView2.ExecuteScriptAsync("!document.querySelector('#organizer-approve-all').disabled&&document.querySelector('#organizer-approve-all').textContent.includes('1 张')")=="true"){prepared=true;break;}await Task.Delay(50);}
        await ControlPage.CoreWebView2.ExecuteScriptAsync("window.__organizerConfirm=window.confirm;window.confirm=()=>true;document.querySelector('#organizer-approve-all').click();window.confirm=window.__organizerConfirm;");
        bool bulk=false;
        for(int i=0;i<60;i++){if(await ControlPage.CoreWebView2.ExecuteScriptAsync("JSON.stringify(window.__organizerBulkIds)==='[\"synthetic-organizer-preview-0\"]'&&document.querySelectorAll('.organizer-tile').length===7&&document.querySelector('#organizer-approve-all').disabled")=="true"){bulk=true;break;}await Task.Delay(50);}
        await ControlPage.CoreWebView2.ExecuteScriptAsync("window.fetch=window.__organizerOriginalFetch;delete window.__organizerOriginalFetch;delete window.__organizerFixture;delete window.__organizerBulkIds;delete window.__organizerConfirm;");
        File.WriteAllText(Path.Combine(_verificationDirectory,"organizer-verification.json"),JsonSerializer.Serialize(new{hotspotBridge=bridge,syntheticPendingUi=rendered,syntheticPreviewsLoaded=previews,connectionGuidance=guidance,syntheticProgress=progress,syntheticPreparationGate=prepared,syntheticBulkSnapshotAndCompletedRemoval=bulk,noNetworkChanges=true,noMediaDeleted=true}));
        return bridge&&rendered&&previews&&guidance&&progress&&prepared&&bulk;
    }
}
