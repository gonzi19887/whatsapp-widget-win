using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace WhatsAppWidgetWin
{
    internal static class NativeMethods
    {
        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_SHOWWINDOW = 0x0040;

        public const int WM_NCLBUTTONDOWN = 0x00A1;
        public const int HTCAPTION = 2;
        public const int HTBOTTOMRIGHT = 17;

        public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWA_BORDER_COLOR = 34;
        public const int DWMWCP_ROUND = 2;

        public const int CS_DROPSHADOW = 0x00020000;

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowPos(
            IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(
            IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);
    }

    internal sealed class RuntimeConfig
    {
        public string RepoDir;
        public string RuntimeDir;
        public string NodeExe;
        public int Port;
        public bool AlwaysOnTop;
        public string PanelAnchor;
        public int PanelWidth;
        public int PanelHeight;

        public string BaseUrl
        {
            get { return "http://127.0.0.1:" + Port; }
        }
    }

    internal sealed class WidgetPanelForm : Form
    {
        private readonly RuntimeConfig _config;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly Action _onSizePersisted;
        private readonly Label _loadingLabel;

        private CoreWebView2Environment _environment;
        private CoreWebView2Controller _controller;
        private bool _initializing;
        private bool _initialized;
        private bool _allowClose;
        private bool _navigated;

        public WidgetPanelForm(RuntimeConfig config, Action onSizePersisted)
        {
            _config = config;
            _onSizePersisted = onSizePersisted;

            Text = "WhatsApp Widget";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = _config.AlwaysOnTop;
            BackColor = Color.FromArgb(15, 20, 23);
            MinimumSize = new Size(340, 460);
            Size = new Size(
                Math.Max(340, _config.PanelWidth > 0 ? _config.PanelWidth : 440),
                Math.Max(460, _config.PanelHeight > 0 ? _config.PanelHeight : 680));

            _loadingLabel = new Label();
            _loadingLabel.Text = "Starting WhatsApp Widget...";
            _loadingLabel.ForeColor = Color.FromArgb(134, 150, 160);
            _loadingLabel.BackColor = BackColor;
            _loadingLabel.Font = new Font("Segoe UI", 10f, FontStyle.Regular);
            _loadingLabel.TextAlign = ContentAlignment.MiddleCenter;
            _loadingLabel.Dock = DockStyle.Fill;
            Controls.Add(_loadingLabel);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ClassStyle |= NativeMethods.CS_DROPSHADOW;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyFramelessChrome();
        }

        private void ApplyFramelessChrome()
        {
            try
            {
                int useDark = 1;
                NativeMethods.DwmSetWindowAttribute(
                    Handle, NativeMethods.DWMWA_USE_IMMERSIVE_DARK_MODE, ref useDark, sizeof(int));

                int round = NativeMethods.DWMWCP_ROUND;
                NativeMethods.DwmSetWindowAttribute(
                    Handle, NativeMethods.DWMWA_WINDOW_CORNER_PREFERENCE, ref round, sizeof(int));

                // Subtle dark border (#26333b in BGR COLORREF)
                int borderBgr = 0x003B3326;
                NativeMethods.DwmSetWindowAttribute(
                    Handle, NativeMethods.DWMWA_BORDER_COLOR, ref borderBgr, sizeof(int));
            }
            catch
            {
                // Older Windows builds ignore DWMWA_WINDOW_CORNER_PREFERENCE safely
            }
        }

        public void PositionForTrigger(Point cursor)
        {
            Screen screen = Screen.FromPoint(cursor);
            if (screen == null) screen = Screen.PrimaryScreen;

            Rectangle wa = screen.WorkingArea;
            Rectangle bounds = screen.Bounds;

            int maxH = Math.Max(460, wa.Height - 24);
            int maxW = Math.Max(340, wa.Width - 24);
            int targetW = Math.Min(Width, maxW);
            int targetH = Math.Min(Height, maxH);
            if (targetW != Width || targetH != Height)
            {
                Size = new Size(targetW, targetH);
            }

            string anchor = string.IsNullOrEmpty(_config.PanelAnchor) ? "auto" : _config.PanelAnchor.ToLowerInvariant();
            bool hasTopDock = (wa.Top - bounds.Top) >= 20;
            bool cursorNearTop = cursor.Y <= wa.Top + 72;
            bool cursorNearBottom = cursor.Y >= wa.Bottom - 72;

            int x;
            int y;

            if (anchor == "top-right")
            {
                x = wa.Right - Width - 12;
                y = wa.Top + 8;
            }
            else if (anchor == "top-center")
            {
                x = wa.Left + (wa.Width - Width) / 2;
                y = wa.Top + 8;
            }
            else if (anchor == "bottom-right")
            {
                x = wa.Right - Width - 12;
                y = wa.Bottom - Height - 12;
            }
            else
            {
                // Auto: follow top PowerToys Dock / cursor when near top, or top-right when top bar exists
                if (cursorNearTop)
                {
                    x = cursor.X - (Width / 2);
                    y = wa.Top + 8;
                }
                else if (hasTopDock && !cursorNearBottom)
                {
                    x = wa.Right - Width - 12;
                    y = wa.Top + 8;
                }
                else
                {
                    x = wa.Right - Width - 12;
                    y = wa.Bottom - Height - 12;
                }
            }

            // Clamp safely inside screen working area
            if (x < wa.Left + 12) x = wa.Left + 12;
            if (x + Width > wa.Right - 12) x = Math.Max(wa.Left + 12, wa.Right - Width - 12);
            if (y < wa.Top + 6) y = wa.Top + 6;
            if (y + Height > wa.Bottom - 6) y = Math.Max(wa.Top + 6, wa.Bottom - Height - 6);

            Location = new Point(x, y);
        }

        public void ShowAndFocus(Point cursor)
        {
            PositionForTrigger(cursor);
            TopMost = _config.AlwaysOnTop;
            if (!Visible)
            {
                Show();
            }
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }
            ApplyTopMostNow(_config.AlwaysOnTop);
            Activate();
            NativeMethods.SetForegroundWindow(Handle);

            if (!_initialized && !_initializing)
            {
                InitializeWebViewAsync();
            }
            else if (_controller != null)
            {
                _controller.IsVisible = true;
                UpdateControllerBounds();
                if (!_navigated)
                {
                    NavigateWhenDaemonReady();
                }
                try { _controller.MoveFocus(CoreWebView2MoveFocusReason.Programmatic); } catch { }
            }
        }

        public void HidePanel()
        {
            if (_controller != null)
            {
                try { _controller.IsVisible = false; } catch { }
            }
            Hide();
        }

        public void ApplyTopMostNow(bool topMost)
        {
            TopMost = topMost;
            if (IsHandleCreated)
            {
                NativeMethods.SetWindowPos(
                    Handle,
                    topMost ? NativeMethods.HWND_TOPMOST : NativeMethods.HWND_NOTOPMOST,
                    0, 0, 0, 0,
                    NativeMethods.SWP_NOMOVE | NativeMethods.SWP_NOSIZE | (Visible ? NativeMethods.SWP_SHOWWINDOW : 0u));
            }
        }

        public void ForceClose()
        {
            _allowClose = true;
            if (_controller != null)
            {
                try { _controller.Close(); } catch { }
                _controller = null;
            }
            Close();
        }

        private async void InitializeWebViewAsync()
        {
            if (_initializing || _initialized) return;
            _initializing = true;

            try
            {
                string userDataDir = Path.Combine(_config.RuntimeDir, "webview2-profile");
                Directory.CreateDirectory(userDataDir);

                _environment = await CoreWebView2Environment.CreateAsync(null, userDataDir, null);
                _controller = await _environment.CreateCoreWebView2ControllerAsync(Handle);

                _controller.DefaultBackgroundColor = BackColor;
                _controller.Bounds = new Rectangle(0, 0, ClientSize.Width, ClientSize.Height);
                _controller.IsVisible = Visible;

                CoreWebView2 core = _controller.CoreWebView2;
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDevToolsEnabled = true;
                core.Settings.IsZoomControlEnabled = false;

                core.WebMessageReceived += OnWebMessageReceived;
                core.NewWindowRequested += OnNewWindowRequested;
                core.NavigationCompleted += delegate
                {
                    _loadingLabel.Visible = false;
                };

                _initialized = true;
                NavigateWhenDaemonReady();
            }
            catch (Exception ex)
            {
                _loadingLabel.Text = "WebView2 init error:\n" + ex.Message;
            }
            finally
            {
                _initializing = false;
            }
        }

        private void NavigateWhenDaemonReady()
        {
            if (_controller == null || _controller.CoreWebView2 == null) return;
            _navigated = true;

            ThreadPool.QueueUserWorkItem(delegate
            {
                for (int i = 0; i < 16; i++)
                {
                    try
                    {
                        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(_config.BaseUrl + "/api/status");
                        req.Timeout = 400;
                        req.Method = "GET";
                        using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                        {
                            if (res.StatusCode == HttpStatusCode.OK) break;
                        }
                    }
                    catch
                    {
                        Thread.Sleep(250);
                    }
                }

                if (!IsDisposed)
                {
                    try
                    {
                        BeginInvoke((Action)delegate
                        {
                            if (_controller != null && _controller.CoreWebView2 != null)
                            {
                                _controller.CoreWebView2.Navigate(_config.BaseUrl);
                                UpdateControllerBounds();
                                _controller.IsVisible = Visible;
                            }
                        });
                    }
                    catch { }
                }
            });
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (!string.IsNullOrEmpty(e.Uri) &&
                (e.Uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                 e.Uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
            {
                try { Process.Start(e.Uri); } catch { }
            }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                string raw = e.TryGetWebMessageAsString();
                if (string.IsNullOrEmpty(raw)) return;

                Dictionary<string, object> msg = _json.Deserialize<Dictionary<string, object>>(raw);
                string type = msg != null && msg.ContainsKey("type") && msg["type"] != null
                    ? msg["type"].ToString()
                    : "";

                if (type == "hide")
                {
                    HidePanel();
                }
                else if (type == "drag")
                {
                    NativeMethods.ReleaseCapture();
                    NativeMethods.SendMessage(Handle, NativeMethods.WM_NCLBUTTONDOWN, (IntPtr)NativeMethods.HTCAPTION, IntPtr.Zero);
                }
                else if (type == "resize-br")
                {
                    NativeMethods.ReleaseCapture();
                    NativeMethods.SendMessage(Handle, NativeMethods.WM_NCLBUTTONDOWN, (IntPtr)NativeMethods.HTBOTTOMRIGHT, IntPtr.Zero);
                    _config.PanelWidth = Width;
                    _config.PanelHeight = Height;
                    if (_onSizePersisted != null) _onSizePersisted();
                }
            }
            catch { }
        }

        private void UpdateControllerBounds()
        {
            if (_controller != null)
            {
                _controller.Bounds = new Rectangle(0, 0, ClientSize.Width, ClientSize.Height);
            }
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            UpdateControllerBounds();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!_allowClose)
            {
                e.Cancel = true;
                HidePanel();
                return;
            }
            base.OnFormClosing(e);
        }
    }

    internal sealed class TrayHostContext : ApplicationContext
    {
        private const string MutexName = "Local\\WhatsAppWidgetWin_SingleInstance_v1";
        private const string ToggleEventName = "Local\\WhatsAppWidgetWin_ToggleEvent_v1";
        private const string QuitEventName = "Local\\WhatsAppWidgetWin_QuitEvent_v1";
        private const string AutostartKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AutostartValueName = "WhatsAppWidgetWin";

        private readonly RuntimeConfig _config;
        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _alwaysOnTopItem;
        private readonly ToolStripMenuItem _autostartItem;
        private readonly Dictionary<string, ToolStripMenuItem> _anchorItems = new Dictionary<string, ToolStripMenuItem>();
        private readonly System.Windows.Forms.Timer _pollTimer;
        private readonly EventWaitHandle _toggleEvent;
        private readonly EventWaitHandle _quitEvent;
        private readonly Control _uiInvoker;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        private Process _daemonProcess;
        private WidgetPanelForm _panelForm;
        private Icon _currentIcon;
        private int _lastUnread = -1;
        private string _lastState = "";
        private string _lastIncomingId;
        private bool _firstPollDone;
        private volatile bool _pollBusy;
        private volatile bool _exiting;
        private DateTime _lastDaemonStart = DateTime.MinValue;

        public TrayHostContext(RuntimeConfig config, EventWaitHandle toggleEvent, EventWaitHandle quitEvent)
        {
            _config = config;
            _toggleEvent = toggleEvent;
            _quitEvent = quitEvent;

            _uiInvoker = new Control();
            _uiInvoker.CreateControl();

            ContextMenuStrip menu = new ContextMenuStrip();

            ToolStripMenuItem toggleItem = new ToolStripMenuItem("Toggle WhatsApp Panel");
            toggleItem.Font = new Font(toggleItem.Font, FontStyle.Bold);
            toggleItem.Click += delegate { TogglePanel(); };
            menu.Items.Add(toggleItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem posMenu = new ToolStripMenuItem("Panel Position");
            AddAnchorOption(posMenu, "auto", "Auto (Follow Dock / Cursor)");
            AddAnchorOption(posMenu, "top-right", "Top Right");
            AddAnchorOption(posMenu, "top-center", "Top Center");
            AddAnchorOption(posMenu, "bottom-right", "Bottom Right");
            UpdateAnchorMenuChecks();
            menu.Items.Add(posMenu);

            _alwaysOnTopItem = new ToolStripMenuItem("Always on Top");
            _alwaysOnTopItem.CheckOnClick = true;
            _alwaysOnTopItem.Checked = _config.AlwaysOnTop;
            _alwaysOnTopItem.Click += delegate
            {
                _config.AlwaysOnTop = _alwaysOnTopItem.Checked;
                SaveSettings();
                if (_panelForm != null && !_panelForm.IsDisposed)
                {
                    _panelForm.ApplyTopMostNow(_config.AlwaysOnTop);
                }
            };
            menu.Items.Add(_alwaysOnTopItem);

            _autostartItem = new ToolStripMenuItem("Start with Windows");
            _autostartItem.CheckOnClick = true;
            _autostartItem.Checked = IsAutostartEnabled();
            _autostartItem.Click += delegate
            {
                SetAutostart(_autostartItem.Checked);
            };
            menu.Items.Add(_autostartItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem openRuntimeItem = new ToolStripMenuItem("Open Local Runtime Folder");
            openRuntimeItem.Click += delegate
            {
                try { Process.Start("explorer.exe", _config.RuntimeDir); } catch { }
            };
            menu.Items.Add(openRuntimeItem);

            ToolStripMenuItem restartDaemonItem = new ToolStripMenuItem("Restart Daemon");
            restartDaemonItem.Click += delegate
            {
                StopManagedDaemon();
                EnsureDaemonRunning(true);
            };
            menu.Items.Add(restartDaemonItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem exitItem = new ToolStripMenuItem("Exit");
            exitItem.Click += delegate { ShutdownAndExit(); };
            menu.Items.Add(exitItem);

            _currentIcon = BuildBadgeIcon(0, "connecting");

            _trayIcon = new NotifyIcon();
            _trayIcon.Icon = _currentIcon;
            _trayIcon.Text = "WhatsApp Widget — Starting...";
            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.Visible = true;
            _trayIcon.MouseClick += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    TogglePanel();
                }
            };
            _trayIcon.BalloonTipClicked += delegate { ShowPanel(); };

            StartSignalListener();
            EnsureDaemonRunning(false);

            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 2000;
            _pollTimer.Tick += delegate { PollStatusAsync(); };
            _pollTimer.Start();

            ThreadPool.QueueUserWorkItem(delegate
            {
                Thread.Sleep(600);
                PollStatusAsync();
            });
        }

        private void AddAnchorOption(ToolStripMenuItem parent, string key, string label)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(label);
            item.Click += delegate
            {
                _config.PanelAnchor = key;
                SaveSettings();
                UpdateAnchorMenuChecks();
                if (_panelForm != null && !_panelForm.IsDisposed && _panelForm.Visible)
                {
                    _panelForm.PositionForTrigger(Cursor.Position);
                }
            };
            _anchorItems[key] = item;
            parent.DropDownItems.Add(item);
        }

        private void UpdateAnchorMenuChecks()
        {
            string current = string.IsNullOrEmpty(_config.PanelAnchor) ? "auto" : _config.PanelAnchor.ToLowerInvariant();
            foreach (KeyValuePair<string, ToolStripMenuItem> pair in _anchorItems)
            {
                pair.Value.Checked = string.Equals(pair.Key, current, StringComparison.OrdinalIgnoreCase);
            }
        }

        private WidgetPanelForm EnsurePanelForm()
        {
            if (_panelForm == null || _panelForm.IsDisposed)
            {
                _panelForm = new WidgetPanelForm(_config, SaveSettings);
            }
            return _panelForm;
        }

        private void StartSignalListener()
        {
            Thread listener = new Thread(delegate()
            {
                WaitHandle[] handles = new WaitHandle[] { _toggleEvent, _quitEvent };
                while (!_exiting)
                {
                    int idx = WaitHandle.WaitAny(handles);
                    if (_exiting) break;
                    if (idx == 0)
                    {
                        RunOnUi(delegate { TogglePanel(); });
                    }
                    else if (idx == 1)
                    {
                        RunOnUi(delegate { ShutdownAndExit(); });
                        break;
                    }
                }
            });
            listener.IsBackground = true;
            listener.Start();
        }

        private void RunOnUi(Action action)
        {
            if (_exiting || _uiInvoker.IsDisposed) return;
            try
            {
                if (_uiInvoker.InvokeRequired)
                {
                    _uiInvoker.BeginInvoke(action);
                }
                else
                {
                    action();
                }
            }
            catch { }
        }

        private bool IsDaemonReachable()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(_config.BaseUrl + "/api/status");
                req.Timeout = 1000;
                req.Method = "GET";
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                {
                    return res.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        private void EnsureDaemonRunning(bool forceRestart)
        {
            if (_exiting) return;
            if (!forceRestart && IsDaemonReachable()) return;

            if (_daemonProcess != null && !_daemonProcess.HasExited)
            {
                return;
            }

            if (!forceRestart && (DateTime.UtcNow - _lastDaemonStart).TotalSeconds < 4)
            {
                return;
            }

            string entryScript = Path.Combine(_config.RepoDir, "daemon", "index.js");
            if (!File.Exists(entryScript))
            {
                return;
            }

            _lastDaemonStart = DateTime.UtcNow;

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = string.IsNullOrEmpty(_config.NodeExe) ? "node" : _config.NodeExe;
                psi.Arguments = "\"" + entryScript + "\"";
                psi.WorkingDirectory = _config.RepoDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.EnvironmentVariables["WHATSAPP_RUNTIME_DIR"] = _config.RuntimeDir;
                psi.EnvironmentVariables["WHATSAPP_PORT"] = _config.Port.ToString();

                Process proc = new Process();
                proc.StartInfo = psi;
                proc.EnableRaisingEvents = true;

                string logPath = Path.Combine(_config.RuntimeDir, "daemon.log");
                object logLock = new object();

                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (!string.IsNullOrEmpty(e.Data))
                    {
                        AppendLog(logPath, logLock, e.Data);
                    }
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (!string.IsNullOrEmpty(e.Data))
                    {
                        AppendLog(logPath, logLock, "[ERR] " + e.Data);
                    }
                };

                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _daemonProcess = proc;
            }
            catch (Exception ex)
            {
                AppendLog(Path.Combine(_config.RuntimeDir, "daemon.log"), new object(), "[TRAY-ERR] " + ex.Message);
            }
        }

        private static void AppendLog(string logPath, object sync, string line)
        {
            lock (sync)
            {
                try
                {
                    File.AppendAllText(
                        logPath,
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine,
                        Encoding.UTF8);
                }
                catch { }
            }
        }

        private void StopManagedDaemon()
        {
            if (_daemonProcess != null)
            {
                try
                {
                    if (!_daemonProcess.HasExited)
                    {
                        _daemonProcess.Kill();
                        _daemonProcess.WaitForExit(2000);
                    }
                }
                catch { }
                try { _daemonProcess.Dispose(); } catch { }
                _daemonProcess = null;
            }
        }

        private void PollStatusAsync()
        {
            if (_pollBusy || _exiting) return;
            _pollBusy = true;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(_config.BaseUrl + "/api/status");
                    req.Timeout = 1500;
                    req.Method = "GET";

                    string body;
                    using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                    using (StreamReader reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                    {
                        body = reader.ReadToEnd();
                    }

                    Dictionary<string, object> data = _json.Deserialize<Dictionary<string, object>>(body);
                    string state = data.ContainsKey("state") && data["state"] != null ? data["state"].ToString() : "connecting";
                    int unread = data.ContainsKey("unreadTotal") && data["unreadTotal"] != null ? Convert.ToInt32(data["unreadTotal"]) : 0;

                    string incomingId = null;
                    string incomingSender = null;
                    string incomingText = null;
                    if (data.ContainsKey("lastIncoming") && data["lastIncoming"] is Dictionary<string, object>)
                    {
                        Dictionary<string, object> inc = (Dictionary<string, object>)data["lastIncoming"];
                        if (inc.ContainsKey("id") && inc["id"] != null) incomingId = inc["id"].ToString();
                        if (inc.ContainsKey("sender") && inc["sender"] != null) incomingSender = inc["sender"].ToString();
                        if (inc.ContainsKey("text") && inc["text"] != null) incomingText = inc["text"].ToString();
                    }

                    RunOnUi(delegate
                    {
                        UpdateTrayState(state, unread, incomingId, incomingSender, incomingText);
                    });
                }
                catch
                {
                    EnsureDaemonRunning(false);
                    RunOnUi(delegate
                    {
                        UpdateTrayState("offline", 0, null, null, null);
                    });
                }
                finally
                {
                    _pollBusy = false;
                }
            });
        }

        private void UpdateTrayState(string state, int unread, string incomingId, string sender, string preview)
        {
            if (_exiting) return;

            if (unread != _lastUnread || state != _lastState)
            {
                _lastUnread = unread;
                _lastState = state;

                Icon nextIcon = BuildBadgeIcon(unread, state);
                Icon prevIcon = _currentIcon;
                _currentIcon = nextIcon;
                _trayIcon.Icon = nextIcon;
                if (prevIcon != null)
                {
                    prevIcon.Dispose();
                }

                string tip;
                if (state == "qr") tip = "WhatsApp Widget — Scan QR to link";
                else if (state == "offline") tip = "WhatsApp Widget — Starting daemon...";
                else if (unread > 0) tip = "WhatsApp Widget — " + unread + " unread";
                else tip = "WhatsApp Widget — Connected";

                if (tip.Length > 63) tip = tip.Substring(0, 63);
                _trayIcon.Text = tip;
            }

            if (!string.IsNullOrEmpty(incomingId))
            {
                if (_firstPollDone && incomingId != _lastIncomingId && unread > 0)
                {
                    string title = string.IsNullOrEmpty(sender) ? "New WhatsApp message" : sender;
                    string text = string.IsNullOrEmpty(preview) ? "New message" : preview;
                    if (text.Length > 120) text = text.Substring(0, 117) + "...";
                    _trayIcon.ShowBalloonTip(4000, title, text, ToolTipIcon.None);
                }
                _lastIncomingId = incomingId;
            }

            _firstPollDone = true;
        }

        private void TogglePanel()
        {
            EnsureDaemonRunning(false);
            WidgetPanelForm panel = EnsurePanelForm();

            if (panel.Visible)
            {
                panel.HidePanel();
            }
            else
            {
                panel.ShowAndFocus(Cursor.Position);
            }
        }

        public void ShowPanel()
        {
            EnsureDaemonRunning(false);
            WidgetPanelForm panel = EnsurePanelForm();
            panel.ShowAndFocus(Cursor.Position);
        }

        private static Icon BuildBadgeIcon(int unread, string state)
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                Color circleColor = Color.FromArgb(0, 168, 132);
                if (state == "offline" || state == "error") circleColor = Color.FromArgb(120, 132, 140);
                else if (state == "qr") circleColor = Color.FromArgb(245, 158, 11);

                using (SolidBrush bgBrush = new SolidBrush(circleColor))
                {
                    g.FillEllipse(bgBrush, 2, 2, 26, 26);
                }

                using (SolidBrush whiteBrush = new SolidBrush(Color.White))
                {
                    g.FillEllipse(whiteBrush, 7, 8, 16, 13);
                    Point[] tail = new Point[] { new Point(9, 19), new Point(7, 24), new Point(14, 20) };
                    g.FillPolygon(whiteBrush, tail);
                }

                using (SolidBrush innerBrush = new SolidBrush(circleColor))
                {
                    g.FillRectangle(innerBrush, 10, 12, 10, 2);
                    g.FillRectangle(innerBrush, 10, 16, 7, 2);
                }

                if (unread > 0)
                {
                    string label = unread > 99 ? "99" : unread.ToString();
                    using (SolidBrush redBrush = new SolidBrush(Color.FromArgb(229, 57, 53)))
                    using (Pen borderPen = new Pen(Color.White, 1.5f))
                    {
                        g.FillEllipse(redBrush, 15, 0, 16, 16);
                        g.DrawEllipse(borderPen, 15, 0, 16, 16);
                    }
                    using (Font font = new Font("Segoe UI", label.Length > 1 ? 6.8f : 8.2f, FontStyle.Bold))
                    using (SolidBrush textBrush = new SolidBrush(Color.White))
                    {
                        StringFormat sf = new StringFormat();
                        sf.Alignment = StringAlignment.Center;
                        sf.LineAlignment = StringAlignment.Center;
                        g.DrawString(label, font, textBrush, new RectangleF(15, 0, 16, 16), sf);
                    }
                }

                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (Icon temp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)temp.Clone();
                    }
                }
                finally
                {
                    NativeMethods.DestroyIcon(hIcon);
                }
            }
        }

        private bool IsAutostartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(AutostartKeyPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(AutostartValueName);
                    return val != null && !string.IsNullOrEmpty(val.ToString());
                }
            }
            catch
            {
                return false;
            }
        }

        private void SetAutostart(bool enable)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(AutostartKeyPath, true))
                {
                    if (key == null) return;
                    if (enable)
                    {
                        string exePath = Application.ExecutablePath;
                        key.SetValue(AutostartValueName, "\"" + exePath + "\"");
                    }
                    else
                    {
                        key.DeleteValue(AutostartValueName, false);
                    }
                }
            }
            catch { }
        }

        private void SaveSettings()
        {
            try
            {
                string settingsPath = Path.Combine(_config.RuntimeDir, "tray-settings.json");
                string payload = _json.Serialize(new Dictionary<string, object>
                {
                    { "alwaysOnTop", _config.AlwaysOnTop },
                    { "panelAnchor", string.IsNullOrEmpty(_config.PanelAnchor) ? "auto" : _config.PanelAnchor },
                    { "panelWidth", _config.PanelWidth },
                    { "panelHeight", _config.PanelHeight }
                });
                File.WriteAllText(settingsPath, payload, Encoding.UTF8);
            }
            catch { }
        }

        private void ShutdownAndExit()
        {
            if (_exiting) return;
            _exiting = true;

            try { _pollTimer.Stop(); } catch { }
            try { _trayIcon.Visible = false; _trayIcon.Dispose(); } catch { }
            if (_currentIcon != null)
            {
                try { _currentIcon.Dispose(); } catch { }
            }

            if (_panelForm != null && !_panelForm.IsDisposed)
            {
                try { _panelForm.ForceClose(); } catch { }
            }

            StopManagedDaemon();
            ExitThread();
        }

        internal static RuntimeConfig LoadConfig()
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string runtimeDir = Environment.GetEnvironmentVariable("WHATSAPP_RUNTIME_DIR");
            if (string.IsNullOrEmpty(runtimeDir))
            {
                runtimeDir = Path.Combine(localAppData, "whatsapp-widget-win");
            }
            Directory.CreateDirectory(runtimeDir);

            RuntimeConfig cfg = new RuntimeConfig();
            cfg.RuntimeDir = runtimeDir;
            cfg.Port = 47821;
            cfg.NodeExe = "node";
            cfg.RepoDir = AppDomain.CurrentDomain.BaseDirectory;
            cfg.AlwaysOnTop = true;
            cfg.PanelAnchor = "auto";
            cfg.PanelWidth = 440;
            cfg.PanelHeight = 680;

            JavaScriptSerializer json = new JavaScriptSerializer();

            string runtimeJson = Path.Combine(runtimeDir, "runtime.json");
            if (File.Exists(runtimeJson))
            {
                try
                {
                    Dictionary<string, object> d = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(runtimeJson, Encoding.UTF8));
                    if (d.ContainsKey("repoDir") && d["repoDir"] != null) cfg.RepoDir = d["repoDir"].ToString();
                    if (d.ContainsKey("runtimeDir") && d["runtimeDir"] != null) cfg.RuntimeDir = d["runtimeDir"].ToString();
                    if (d.ContainsKey("nodeExe") && d["nodeExe"] != null) cfg.NodeExe = d["nodeExe"].ToString();
                    if (d.ContainsKey("port") && d["port"] != null) cfg.Port = Convert.ToInt32(d["port"]);
                }
                catch { }
            }

            string settingsJson = Path.Combine(runtimeDir, "tray-settings.json");
            if (File.Exists(settingsJson))
            {
                try
                {
                    Dictionary<string, object> s = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(settingsJson, Encoding.UTF8));
                    if (s.ContainsKey("alwaysOnTop") && s["alwaysOnTop"] != null)
                    {
                        cfg.AlwaysOnTop = Convert.ToBoolean(s["alwaysOnTop"]);
                    }
                    if (s.ContainsKey("panelAnchor") && s["panelAnchor"] != null)
                    {
                        cfg.PanelAnchor = s["panelAnchor"].ToString();
                    }
                    if (s.ContainsKey("panelWidth") && s["panelWidth"] != null)
                    {
                        cfg.PanelWidth = Convert.ToInt32(s["panelWidth"]);
                    }
                    if (s.ContainsKey("panelHeight") && s["panelHeight"] != null)
                    {
                        cfg.PanelHeight = Convert.ToInt32(s["panelHeight"]);
                    }
                }
                catch { }
            }

            return cfg;
        }

        [STAThread]
        public static void Main(string[] args)
        {
            bool wantsQuit = false;
            bool wantsShow = false;
            foreach (string arg in args)
            {
                if (string.Equals(arg, "--quit", StringComparison.OrdinalIgnoreCase)) wantsQuit = true;
                if (string.Equals(arg, "--show", StringComparison.OrdinalIgnoreCase)) wantsShow = true;
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            using (EventWaitHandle toggleEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ToggleEventName))
            using (EventWaitHandle quitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, QuitEventName))
            {
                if (!createdNew)
                {
                    if (wantsQuit)
                    {
                        quitEvent.Set();
                    }
                    else
                    {
                        toggleEvent.Set();
                    }
                    return;
                }

                if (wantsQuit)
                {
                    return;
                }

                try { NativeMethods.SetProcessDPIAware(); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                RuntimeConfig cfg = LoadConfig();
                TrayHostContext ctx = new TrayHostContext(cfg, toggleEvent, quitEvent);
                if (wantsShow)
                {
                    ctx.ShowPanel();
                }
                Application.Run(ctx);
            }
        }
    }
}
