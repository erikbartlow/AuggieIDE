namespace CodedThought.AuggieIDE;

internal static class Brand
{
    public static readonly Color Charcoal = Color.FromArgb(0x10, 0x17, 0x19);
    public static readonly Color Panel = Color.FromArgb(0x17, 0x21, 0x24);
    public static readonly Color Line = Color.FromArgb(0x2A, 0x35, 0x38);
    public static readonly Color Text = Color.FromArgb(0xF1, 0xF4, 0xEE);
    public static readonly Color Cyan = Color.FromArgb(0x20, 0xCE, 0xE2);
    public static readonly Color Gold = Color.FromArgb(0xFF, 0xD3, 0x41);

    public static Color MenuBackground(bool light) => light ? Color.FromArgb(0xE9, 0xF0, 0xEF) : Panel;
    public static Color MenuText(bool light) => light ? Color.FromArgb(0x18, 0x2C, 0x30) : Text;
}

internal sealed class BrandMenuColors(bool light) : ProfessionalColorTable
{
    private readonly Color _background = Brand.MenuBackground(light);
    private readonly Color _line = light ? Color.FromArgb(0xBD, 0xCF, 0xCE) : Brand.Line;
    private readonly Color _selected = light ? Color.FromArgb(0xD4, 0xF1, 0xF5) : Color.FromArgb(0x14, 0x36, 0x3E);

    public override Color MenuStripGradientBegin => _background;
    public override Color MenuStripGradientEnd => _background;
    public override Color ToolStripDropDownBackground => _background;
    public override Color ImageMarginGradientBegin => _background;
    public override Color ImageMarginGradientMiddle => _background;
    public override Color ImageMarginGradientEnd => _background;
    public override Color MenuItemSelected => _selected;
    public override Color MenuItemSelectedGradientBegin => _selected;
    public override Color MenuItemSelectedGradientEnd => _selected;
    public override Color MenuItemPressedGradientBegin => _selected;
    public override Color MenuItemPressedGradientMiddle => _selected;
    public override Color MenuItemPressedGradientEnd => _selected;
    public override Color MenuItemBorder => _line;
    public override Color MenuBorder => _line;
    public override Color SeparatorDark => _line;
    public override Color SeparatorLight => _background;
}
