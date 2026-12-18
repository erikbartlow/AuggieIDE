namespace CodedThought.AuggieIDE;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();

        try
        {
            var options = DesktopOptions.Create(args);
            using var mutex = new Mutex(true, $"Local\\CodedThought.AuggieIDE.{options.Port}", out var firstInstance);
            if (!firstInstance)
            {
                MessageBox.Show("Auggie IDE is already open.", "Auggie IDE",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            using var form = new MainForm(options);
            Application.Run(form);
        }
        catch (Exception exception)
        {
            MessageBox.Show(exception.Message, "Auggie IDE could not start",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
