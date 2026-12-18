using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace CodedThought.AuggieIDE;

internal sealed class MainForm : Form
{
    private readonly DesktopOptions _options;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Brand.Charcoal };
    private readonly MenuStrip _menu = new() { Dock = DockStyle.Top };
    private readonly Label _loading = new()
    {
        Dock = DockStyle.Fill,
        BackColor = Brand.Charcoal,
        ForeColor = Brand.Text,
        TextAlign = ContentAlignment.MiddleCenter,
        Font = new Font("Segoe UI", 13),
        Text = "Auggie IDE\n\nStarting the local development environment…",
        Padding = new Padding(32)
    };
    private readonly List<ToolStripMenuItem> _pageActions = [];
    private LocalBackend? _backend;
    private Task? _startup;
    private bool _pageReady;
    private bool _checkingClose;
    private bool _allowClose;

    public MainForm(DesktopOptions options)
    {
        _options = options;
        Text = "Auggie IDE · CodedThought";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Brand.Charcoal;
        MinimumSize = new Size(900, 620);
        Size = new Size(1450, 950);
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        BuildMenu();

        var content = new Panel { Dock = DockStyle.Fill, BackColor = Brand.Charcoal };
        content.Controls.Add(_webView);
        content.Controls.Add(_loading);
        _loading.BringToFront();
        Controls.Add(content);
        Controls.Add(_menu);
        MainMenuStrip = _menu;
        ApplyTheme(false);
    }

    private void BuildMenu()
    {
        var file = new ToolStripMenuItem("&File");
        file.DropDownItems.AddRange([
            PageAction("&Open workspace…", "openWorkspace", Keys.Control | Keys.O),
            PageAction("&New session", "newSession", Keys.Control | Keys.N),
            PageAction("&Find file…", "findFile", Keys.Control | Keys.P),
            PageAction("&Save file", "saveFile", Keys.Control | Keys.S),
            PageAction("E&xport conversation…", "exportSession"),
            new ToolStripSeparator(),
            PageAction("&Settings…", "settings"),
            new ToolStripSeparator(),
            new ToolStripMenuItem("E&xit", null, (_, _) => Close())
        ]);
        var view = new ToolStripMenuItem("&View");
        view.DropDownItems.AddRange([
            PageAction("Toggle &workbench", "toggleWorkbench"),
            PageAction("Switch &theme", "toggleTheme")
        ]);
        var help = new ToolStripMenuItem("&Help");
        help.DropDownItems.Add(new ToolStripMenuItem("&About Auggie IDE", null, (_, _) =>
            MessageBox.Show(this, "Auggie IDE 1.0\nCodedThought\n\nWindows Forms desktop workbench for Auggie CLI.",
                "About", MessageBoxButtons.OK, MessageBoxIcon.Information)));
        _menu.Items.AddRange([file, view, help]);
    }

    private ToolStripMenuItem PageAction(string label, string action, Keys shortcut = Keys.None)
    {
        var item = new ToolStripMenuItem(label) { ShortcutKeys = shortcut, Enabled = false };
        item.Click += async (_, _) =>
        {
            try
            {
                if (_pageReady)
                    await _webView.ExecuteScriptAsync($"window.auggieDesktop?.command({JsonSerializer.Serialize(action)});");
            }
            catch (Exception exception)
            {
                MessageBox.Show(this, exception.Message, "Auggie IDE", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        };
        _pageActions.Add(item);
        return item;
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        _startup = InitializeAsync();
    }

    private async Task InitializeAsync()
    {
        try
        {
            _backend = await LocalBackend.StartAsync(_options, _lifetime.Token);
            _lifetime.Token.ThrowIfCancellationRequested();
            _loading.Text = "Auggie IDE\n\nLoading the workbench…";

            Directory.CreateDirectory(_options.WebViewDirectory);
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: _options.WebViewDirectory);
            await _webView.EnsureCoreWebView2Async(environment);
            _lifetime.Token.ThrowIfCancellationRequested();
            var core = _webView.CoreWebView2;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsStatusBarEnabled = false;
            core.NavigationStarting += (_, args) => { if (!IsAppOrigin(args.Uri)) args.Cancel = true; };
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.WebMessageReceived += HandleWebMessage;
            core.DownloadStarting += HandleDownload;
            if (_options.RequestedWorkspace is not null)
                await core.AddScriptToExecuteOnDocumentCreatedAsync("window.auggieHostOpeningWorkspace = true;");

            var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            EventHandler<CoreWebView2NavigationCompletedEventArgs>? handler = null;
            handler = (_, args) =>
            {
                core.NavigationCompleted -= handler;
                if (args.IsSuccess) loaded.TrySetResult(true);
                else loaded.TrySetException(new InvalidOperationException($"Could not load Auggie IDE ({args.WebErrorStatus})."));
            };
            core.NavigationCompleted += handler;
            core.Navigate(_options.Address.AbsoluteUri);
            await loaded.Task.WaitAsync(TimeSpan.FromSeconds(25), _lifetime.Token);
            _lifetime.Token.ThrowIfCancellationRequested();

            _pageReady = true;
            foreach (var action in _pageActions) action.Enabled = true;
            _loading.Visible = false;
            _webView.Focus();
            if (_options.RequestedWorkspace is { } workspace)
            {
                await _webView.ExecuteScriptAsync(
                    $"window.auggieDesktop?.openWorkspace({JsonSerializer.Serialize(workspace)}).catch(error => toast(error.message, true));");
            }
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
        {
            // Closing while initialization is in progress.
        }
        catch (Exception exception)
        {
            LogStartupError(exception);
            _pageReady = false;
            _loading.Visible = true;
            _loading.Text = $"Auggie IDE could not start.\n\n{exception.Message}\n\nEnsure Node.js and the Microsoft Edge WebView2 Runtime are installed, then reopen the app.";
            _loading.ForeColor = Brand.Gold;
            if (_backend is not null)
            {
                await _backend.DisposeAsync();
                _backend = null;
            }
        }
    }

    private void LogStartupError(Exception exception)
    {
        try
        {
            Directory.CreateDirectory(_options.DataDirectory);
            File.AppendAllText(Path.Combine(_options.DataDirectory, "desktop.log"),
                $"{DateTimeOffset.Now:O}{Environment.NewLine}{exception}{Environment.NewLine}");
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private bool IsAppOrigin(string source)
    {
        return Uri.TryCreate(source, UriKind.Absolute, out var address)
               && address.Scheme == _options.Address.Scheme
               && address.Host == _options.Address.Host
               && address.Port == _options.Address.Port;
    }

    private void HandleWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (!IsAppOrigin(args.Source)) return;
        try
        {
            using var json = JsonDocument.Parse(args.WebMessageAsJson);
            var message = json.RootElement;
            if (message.ValueKind != JsonValueKind.Object
                || !message.TryGetProperty("type", out var type)
                || type.ValueKind != JsonValueKind.String) return;

            switch (type.GetString())
            {
                case "pickWorkspace":
                    var current = message.TryGetProperty("path", out var path) && path.ValueKind == JsonValueKind.String
                        ? path.GetString() : null;
                    BeginInvoke(() => PickWorkspace(current));
                    break;
                case "themeChanged":
                    if (message.TryGetProperty("theme", out var theme) && theme.ValueKind == JsonValueKind.String)
                        ApplyTheme(theme.GetString() == "light");
                    break;
            }
        }
        catch (JsonException)
        {
            // Ignore messages outside the desktop bridge contract.
        }
    }

    private void PickWorkspace(string? current)
    {
        if (IsDisposed || _webView.CoreWebView2 is null) return;
        using var dialog = new FolderBrowserDialog
        {
            Description = "Choose a project folder",
            UseDescriptionForTitle = true,
            ShowNewFolderButton = true,
            InitialDirectory = Directory.Exists(current) ? current : _options.InitialWorkspace
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        _webView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new
        {
            type = "workspacePicked",
            path = dialog.SelectedPath
        }));
    }

    private void HandleDownload(object? sender, CoreWebView2DownloadStartingEventArgs args)
    {
        var deferral = args.GetDeferral();
        BeginInvoke(() =>
        {
            try
            {
                using var dialog = new SaveFileDialog
                {
                    Title = "Export conversation",
                    FileName = Path.GetFileName(args.ResultFilePath),
                    Filter = "Markdown files (*.md)|*.md|All files (*.*)|*.*",
                    AddExtension = true,
                    DefaultExt = "md",
                    OverwritePrompt = true
                };
                args.Handled = true;
                if (dialog.ShowDialog(this) == DialogResult.OK) args.ResultFilePath = dialog.FileName;
                else args.Cancel = true;
            }
            finally { deferral.Complete(); }
        });
    }

    private void ApplyTheme(bool light)
    {
        _menu.BackColor = Brand.MenuBackground(light);
        _menu.ForeColor = Brand.MenuText(light);
        _menu.Renderer = new ToolStripProfessionalRenderer(new BrandMenuColors(light));
        foreach (ToolStripMenuItem item in _menu.Items) ApplyMenuColors(item, light);
        if (IsHandleCreated)
        {
            var enabled = light ? 0 : 1;
            DwmSetWindowAttribute(Handle, 20, ref enabled, sizeof(int));
        }
    }

    private static void ApplyMenuColors(ToolStripMenuItem item, bool light)
    {
        item.ForeColor = Brand.MenuText(light);
        if (!item.HasDropDownItems) return;
        item.DropDown.BackColor = Brand.MenuBackground(light);
        foreach (ToolStripMenuItem child in item.DropDownItems.OfType<ToolStripMenuItem>())
            ApplyMenuColors(child, light);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        var enabled = 1;
        DwmSetWindowAttribute(Handle, 20, ref enabled, sizeof(int));
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (_allowClose)
        {
            base.OnFormClosing(e);
            return;
        }

        e.Cancel = true;
        if (_checkingClose) return;
        _checkingClose = true;
        _ = CloseAsync();
    }

    private async Task CloseAsync()
    {
        try
        {
            if (_pageReady)
            {
                var result = await _webView.ExecuteScriptAsync("window.auggieDesktop?.closeState()");
                using var json = JsonDocument.Parse(result);
                if (json.RootElement.ValueKind == JsonValueKind.Object)
                {
                    var unsaved = json.RootElement.GetProperty("unsaved").GetInt32();
                    var active = _backend?.OwnsProcess == true ? json.RootElement.GetProperty("active").GetInt32() : 0;
                    if (unsaved > 0 || active > 0)
                    {
                        var message = (unsaved > 0 ? $"{unsaved} editor tab(s) have unsaved changes.\n" : "")
                                      + (active > 0 ? $"{active} agent or terminal operation(s) are still running.\n" : "")
                                      + "\nExit Auggie IDE?";
                        if (MessageBox.Show(this, message, "Exit Auggie IDE", MessageBoxButtons.YesNo,
                                MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes)
                        {
                            _checkingClose = false;
                            return;
                        }
                    }
                }
            }
        }
        catch (Exception exception) when (exception is InvalidOperationException or JsonException or COMException)
        {
            // The workbench may already be unavailable during shutdown.
        }

        _lifetime.Cancel();
        try
        {
            if (_startup is not null) await _startup;
            if (_backend is not null) await _backend.DisposeAsync();
        }
        catch (Exception exception)
        {
            MessageBox.Show(this, exception.Message, "Auggie IDE shutdown", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally
        {
            _allowClose = true;
            if (!IsDisposed) BeginInvoke(Close);
        }
    }
}
