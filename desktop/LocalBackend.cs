using System.Diagnostics;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace CodedThought.AuggieIDE;

internal sealed class LocalBackend : IAsyncDisposable
{
    private readonly DesktopOptions _options;
    private readonly HttpClient _http = new(new HttpClientHandler { UseProxy = false })
    {
        Timeout = TimeSpan.FromSeconds(2)
    };
    private readonly StringBuilder _log = new();
    private readonly string _shutdownToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    private Process? _process;
    private bool _disposed;

    public bool OwnsProcess => _process is not null;

    private LocalBackend(DesktopOptions options)
    {
        _options = options;
        _http.BaseAddress = options.Address;
    }

    public static async Task<LocalBackend> StartAsync(DesktopOptions options, CancellationToken cancellation)
    {
        var backend = new LocalBackend(options);
        try
        {
            // Reuse a running web IDE so it and WinForms share the same sessions.
            if (await backend.IsReadyAsync(cancellation))
                return backend;

            Directory.CreateDirectory(options.DataDirectory);
            var info = new ProcessStartInfo(options.NodeExecutable)
            {
                WorkingDirectory = options.BackendDirectory,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            info.ArgumentList.Add(Path.Combine(options.BackendDirectory, "server.js"));
            info.Environment["PORT"] = options.Port.ToString();
            info.Environment["AUGGIE_IDE_DATA"] = options.DataDirectory;
            info.Environment["AUGGIE_IDE_WORKSPACE"] = options.InitialWorkspace;
            info.Environment["AUGGIE_IDE_SHUTDOWN_TOKEN"] = backend._shutdownToken;

            try
            {
                backend._process = Process.Start(info)
                    ?? throw new InvalidOperationException("Node.js did not start.");
            }
            catch (System.ComponentModel.Win32Exception exception)
            {
                throw new InvalidOperationException(
                    "Node.js is required to run the IDE backend. Install Node.js or set AUGGIE_IDE_NODE to the path of node.exe.", exception);
            }

            backend._process.OutputDataReceived += (_, args) => backend.AppendLog(args.Data);
            backend._process.ErrorDataReceived += (_, args) => backend.AppendLog(args.Data);
            backend._process.BeginOutputReadLine();
            backend._process.BeginErrorReadLine();

            using var startupTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            startupTimeout.CancelAfter(TimeSpan.FromSeconds(20));
            try
            {
                while (!startupTimeout.IsCancellationRequested)
                {
                    if (backend._process.HasExited)
                    {
                        backend._process.WaitForExit();
                        throw new InvalidOperationException(
                            $"The IDE backend exited with code {backend._process.ExitCode}.\n{backend.ReadLog()}");
                    }
                    if (await backend.IsReadyAsync(startupTimeout.Token))
                        return backend;
                    await Task.Delay(150, startupTimeout.Token);
                }
            }
            catch (OperationCanceledException) when (!cancellation.IsCancellationRequested)
            {
                throw new TimeoutException($"The IDE backend did not become ready on port {options.Port}.\n{backend.ReadLog()}");
            }

            cancellation.ThrowIfCancellationRequested();
            throw new TimeoutException("The IDE backend did not become ready.");
        }
        catch
        {
            await backend.DisposeAsync();
            throw;
        }
    }

    private async Task<bool> IsReadyAsync(CancellationToken cancellation)
    {
        try
        {
            using var response = await _http.GetAsync("api/state", cancellation);
            if (!response.IsSuccessStatusCode) return false;
            await using var stream = await response.Content.ReadAsStreamAsync(cancellation);
            using var json = await JsonDocument.ParseAsync(stream, cancellationToken: cancellation);
            var state = json.RootElement;
            return state.ValueKind == JsonValueKind.Object
                && state.TryGetProperty("workspaces", out var workspaces) && workspaces.ValueKind == JsonValueKind.Array
                && state.TryGetProperty("sessions", out var sessions) && sessions.ValueKind == JsonValueKind.Array
                && state.TryGetProperty("settings", out var settings) && settings.ValueKind == JsonValueKind.Object;
        }
        catch (Exception exception) when (exception is HttpRequestException or JsonException or TaskCanceledException)
        {
            cancellation.ThrowIfCancellationRequested();
            return false;
        }
    }

    private void AppendLog(string? line)
    {
        if (line is null) return;
        lock (_log)
        {
            _log.AppendLine(line);
            if (_log.Length > 6000) _log.Remove(0, _log.Length - 6000);
        }
    }

    private string ReadLog()
    {
        lock (_log) return _log.ToString().Trim();
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed) return;
        _disposed = true;
        try
        {
            if (_process is null || _process.HasExited) return;

            // Only the process started by this host receives the private shutdown token.
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, "api/host/shutdown");
                request.Headers.Add("X-Auggie-IDE", "1");
                request.Content = JsonContent.Create(new { token = _shutdownToken });
                using var response = await _http.SendAsync(request);
                if (response.IsSuccessStatusCode)
                {
                    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                    await _process.WaitForExitAsync(timeout.Token);
                }
            }
            catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException)
            {
                // The fallback below also covers a crashed or unresponsive backend.
            }

            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
                await _process.WaitForExitAsync();
            }
        }
        finally
        {
            _process?.Dispose();
            _http.Dispose();
        }
    }
}
