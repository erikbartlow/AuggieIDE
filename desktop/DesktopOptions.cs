namespace CodedThought.AuggieIDE;

internal sealed record DesktopOptions(
    int Port,
    string BackendDirectory,
    string DataDirectory,
    string WebViewDirectory,
    string InitialWorkspace,
    string? RequestedWorkspace,
    string NodeExecutable)
{
    public Uri Address => new($"http://127.0.0.1:{Port}/");

    public static DesktopOptions Create(string[] args)
    {
        var source = FindSourceDirectory();
        var backend = Path.Combine(AppContext.BaseDirectory, "backend");
        if (!File.Exists(Path.Combine(backend, "server.js")))
        {
            backend = source ?? throw new DirectoryNotFoundException(
                "The IDE backend is missing from this installation. Rebuild or reinstall the desktop app.");
        }

        var localData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "CodedThought", "AuggieIDE");
        var data = Environment.GetEnvironmentVariable("AUGGIE_IDE_DATA")
                   ?? (source is null ? Path.Combine(localData, "data") : Path.Combine(source, ".auggie-ide"));
        var webView = Environment.GetEnvironmentVariable("AUGGIE_IDE_WEBVIEW_DATA")
                      ?? Path.Combine(localData, "WebView2");
        var portText = Environment.GetEnvironmentVariable("PORT") ?? "4317";
        if (!int.TryParse(portText, out var port) || port is < 1 or > 65535)
            throw new ArgumentException("PORT must be an integer between 1 and 65535.");

        string? requestedWorkspace = null;
        if (args.Length != 0)
        {
            if (args.Length != 2 || args[0] != "--workspace")
                throw new ArgumentException("Usage: AuggieIDE.WinForms.exe [--workspace <folder>]");
            requestedWorkspace = Path.GetFullPath(args[1]);
            if (!Directory.Exists(requestedWorkspace))
                throw new DirectoryNotFoundException($"Workspace folder does not exist: {requestedWorkspace}");
        }

        var initialWorkspace = requestedWorkspace
                               ?? Environment.GetEnvironmentVariable("AUGGIE_IDE_WORKSPACE")
                               ?? source
                               ?? Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
        if (!Directory.Exists(initialWorkspace))
            initialWorkspace = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        var bundledNode = Path.Combine(AppContext.BaseDirectory, "runtime", "node.exe");
        var nodeExecutable = Environment.GetEnvironmentVariable("AUGGIE_IDE_NODE")
                             ?? (File.Exists(bundledNode) ? bundledNode : "node.exe");

        return new DesktopOptions(port, backend, Path.GetFullPath(data), Path.GetFullPath(webView),
            initialWorkspace, requestedWorkspace, nodeExecutable);
    }

    private static string? FindSourceDirectory()
    {
        for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory is not null; directory = directory.Parent)
        {
            if (File.Exists(Path.Combine(directory.FullName, "server.js"))
                && File.Exists(Path.Combine(directory.FullName, "package.json"))
                && Directory.Exists(Path.Combine(directory.FullName, "public")))
                return directory.FullName;
        }
        return null;
    }
}
