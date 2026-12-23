// On-demand updater for the portable Windows build. The verification key and
// channel are embedded at build time. A release never supplies a download URL.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyProduct("CloudBrowser")]
[assembly: AssemblyTitle("CloudBrowser Update")]
internal static class CloudUpdate {
    const string Title = "CloudBrowser · Обновление";
    const string Stamp = "CloudBuild.txt";
    const string GitHubChannel = "https://github.com/Rayunz/CloudBrowser/releases/latest/download/";
    const int MaxGitHubRedirects = 2;
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly Uri Channel = new Uri(Resource("channel"));

    static string Resource(string name) {
        using (var input = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
        using (var reader = new StreamReader(input)) return reader.ReadToEnd().Trim();
    }

    static void Copy(Stream from, Stream to, long maximum) {
        byte[] buffer = new byte[131072];
        int count;
        while ((count = from.Read(buffer, 0, buffer.Length)) != 0) {
            if ((maximum -= count) < 0) throw new InvalidDataException("Превышен размер файла.");
            to.Write(buffer, 0, count);
        }
    }

    // latest/download -> releases/download/<tag>/<same file> -> signed asset URL.
    // Only github.com may redirect; the asset's temporary query stays on its host.
    static Uri GitHubRedirect(Uri source, string name, string location, int redirects) {
        Uri next;
        if (Channel.OriginalString == GitHubChannel && source.Host == "github.com" && redirects < MaxGitHubRedirects &&
            Uri.TryCreate(location, UriKind.Absolute, out next) && next.IsWellFormedOriginalString() &&
            next.Scheme == Uri.UriSchemeHttps && next.IsDefaultPort && next.UserInfo.Length == 0 && next.Fragment.Length == 0) {
            if (redirects == 0 && next.Host == "github.com" && next.Query.Length == 0 &&
                Regex.IsMatch(next.AbsolutePath, @"\A/Rayunz/CloudBrowser/releases/download/[A-Za-z0-9_.+-]+/" + Regex.Escape(name) + @"\z"))
                return next;
            if (next.Host == "release-assets.githubusercontent.com" || next.Host == "objects.githubusercontent.com")
                return next;
        }
        throw new InvalidDataException("Недопустимое перенаправление канала.");
    }

    static void Fetch(string name, Stream output, long limit) {
        Uri url = new Uri(Channel, name);
        if (url.IsFile && !url.IsUnc) {
            using (var file = File.OpenRead(url.LocalPath)) Copy(file, output, limit);
            return;
        }
        if (url.Scheme != Uri.UriSchemeHttps || url.UserInfo.Length != 0) throw new InvalidDataException("Требуется канал HTTPS.");
        for (int redirects = 0; ; redirects++) {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.AllowAutoRedirect = false;
            request.Credentials = null;
            request.CookieContainer = null;
            request.Timeout = 20000;
            request.ReadWriteTimeout = 60000;
            request.UserAgent = "CloudBrowser-Update/1.0";
            using (var response = (HttpWebResponse)request.GetResponse()) {
                if (response.StatusCode == HttpStatusCode.OK) {
                    using (var body = response.GetResponseStream()) Copy(body, output, limit);
                    return;
                }
                int status = (int)response.StatusCode;
                if (status != 301 && status != 302 && status != 303 && status != 307 && status != 308)
                    throw new IOException("Канал недоступен.");
                url = GitHubRedirect(url, name, response.Headers[HttpResponseHeader.Location], redirects);
            }
        }
    }

    // Signed line: product|version|build|archive length|SHA-256 (base64).
    static string[] Manifest() {
        string[] lines;
        using (var bytes = new MemoryStream()) {
            Fetch("stable.txt", bytes, 4096);
            lines = Encoding.ASCII.GetString(bytes.ToArray()).Trim().Split('\n');
        }
        if (lines.Length != 2) throw new InvalidDataException();
        using (var key = new RSACryptoServiceProvider(new CspParameters(24))) {
            key.PersistKeyInCsp = false;
            key.FromXmlString(Resource("verification-key"));
            if (!key.VerifyData(Encoding.ASCII.GetBytes(lines[0]), "SHA256", Convert.FromBase64String(lines[1])))
                throw new InvalidDataException("Подпись выпуска недействительна.");
        }
        var release = lines[0].Split('|');
        if (release.Length != 5 || release[0] != "CloudBrowser-win-x64" ||
            !Regex.IsMatch(release[1], @"^\d+\.\d+\.\d+\.\d+$") || !Regex.IsMatch(release[2], @"^[1-9]\d{0,8}$"))
            throw new InvalidDataException("Некорректный выпуск.");
        return release;
    }

    static bool IsNew(Version version, int build) {
        Version current = new Version(FileVersionInfo.GetVersionInfo(Path.Combine(Root, "chrome.exe")).FileVersion);
        var path = Path.Combine(Root, Stamp);
        int installed = File.Exists(path) ? int.Parse(File.ReadAllText(path)) : 0;
        return version > current || (version == current && build > installed);
    }

    static List<string> Download(string[] release, string stage) {
        var files = new List<string>();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long size = long.Parse(release[3]);
        if (size <= 0 || size > 1073741824) throw new InvalidDataException();
        string zip = Path.Combine(stage, "package.zip");
        using (var file = new FileStream(zip, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None)) {
            Fetch("CloudBrowser-" + release[1] + "-" + release[2] + ".zip", file, size);
            file.Position = 0;
            using (var sha = SHA256.Create()) {
                if (file.Length != size || Convert.ToBase64String(sha.ComputeHash(file)) != release[4])
                    throw new InvalidDataException("Контрольная сумма пакета не совпала.");
            }
            file.Position = 0;
            long remaining = 2147483648L;
            using (var archive = new ZipArchive(file, ZipArchiveMode.Read)) {
                foreach (var entry in archive.Entries) {
                    string name = entry.FullName.Replace('\\', '/');
                    if (!Regex.IsMatch(name, @"^(?:(?:locales|hyphen-data|resources|IwaKeyDistribution|MEIPreload)/[a-zA-Z0-9_./-]+|[a-zA-Z0-9_.-]+)$") ||
                        name.Contains("..") || name.Contains("//") || name.EndsWith("/") || !names.Add(name) || (remaining -= entry.Length) < 0)
                        throw new InvalidDataException("Некорректный путь в архиве.");
                    // The bootstrapper is distributed with the initial installation.
                    if (name.Equals("CloudUpdate.exe", StringComparison.OrdinalIgnoreCase)) continue;
                    string path = Path.Combine(stage, name);
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    using (var input = entry.Open())
                    using (var output = new FileStream(path, FileMode.CreateNew)) Copy(input, output, entry.Length);
                    files.Add(name);
                }
            }
        }
        foreach (var name in new [] {"chrome.exe", release[1] + ".manifest", "chrome.dll", "chrome_elf.dll",
                                     "chrome_100_percent.pak", "chrome_200_percent.pak", "v8_context_snapshot.bin",
                                     "resources.pak", "icudtl.dat", "locales/en-US.pak", "locales/ru.pak", Stamp}) {
            if (!names.Contains(name)) throw new InvalidDataException("Нет файла: " + name);
        }
        if (FileVersionInfo.GetVersionInfo(Path.Combine(stage, "chrome.exe")).FileVersion != release[1] ||
            FileVersionInfo.GetVersionInfo(Path.Combine(stage, "chrome.dll")).FileVersion != release[1] ||
            File.ReadAllText(Path.Combine(stage, Stamp)).Trim() != release[2]) throw new InvalidDataException("Неполная сборка.");
        return files;
    }

    static bool BrowserOpen() {
        foreach (string name in new [] {"chrome.exe", "Cloud.exe", "chrome.dll"}) {
            string path = Path.Combine(Root, name);
            if (!File.Exists(path)) continue;
            try { using (File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {} }
            catch (IOException) { return true; }
        }
        return false;
    }

    static void Install(string stage, List<string> files) {
        string backup = Path.Combine(Root, ".backup-" + Guid.NewGuid().ToString("N"));
        var touched = new Stack<string>();
        // Keep the entry point out of the way until the other files are ready.
        const string exe = "chrome.exe";
        string entry = Path.Combine(Root, exe);
        string oldEntry = Path.Combine(backup, exe);
        Directory.CreateDirectory(backup);
        try {
            File.Move(entry, oldEntry);
            foreach (var name in files) {
                if (name.Equals(exe, StringComparison.OrdinalIgnoreCase)) continue;
                var path = Path.Combine(Root, name);
                var old = Path.Combine(backup, name);
                for (var parent = Directory.GetParent(path); parent != null && !parent.FullName.Equals(Root.TrimEnd('\\'),StringComparison.OrdinalIgnoreCase); parent = parent.Parent) {
                    if (parent.Exists && (parent.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Папка перенаправлена.");
                }
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                if (File.Exists(path)) {
                    Directory.CreateDirectory(Path.GetDirectoryName(old));
                    File.Replace(Path.Combine(stage, name), path, old);
                } else {
                    File.Move(Path.Combine(stage, name), path);
                }
                touched.Push(name);
            }
            File.Move(Path.Combine(stage, exe), entry);
        } catch {
            bool restored = true;
            while (touched.Count != 0) {
                string name = touched.Pop();
                var path = Path.Combine(Root, name);
                var old = Path.Combine(backup, name);
                try {
                    if (File.Exists(old)) File.Replace(old, path, null);
                    else File.Delete(path);
                } catch (IOException) { restored = false; }
                  catch (UnauthorizedAccessException) { restored = false; }
            }
            if (!restored) throw new IOException("Восстановите предыдущую версию из " + backup);
            if (File.Exists(oldEntry)) File.Move(oldEntry, entry);
            Clean(backup);
            throw;
        }
        Clean(backup);
    }

    static void Clean(string path) {
        try { if (Directory.Exists(path)) Directory.Delete(path, true); }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
    }

    [STAThread]
    static int Main(string[] args) {
        bool verify = args.Length == 1 && args[0] == "--verify";
        string stage = Path.Combine(Root, ".update-" + Guid.NewGuid().ToString("N"));
        bool first;
        using (var mutex = new Mutex(true, @"Local\CloudBrowserUpdater", out first)) {
            if (!first) return 2;
            try {
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                var release = Manifest();
                var version = new Version(release[1]);
                int build = int.Parse(release[2]);
                if (!verify) {
                    if (!IsNew(version, build)) {
                        MessageBox.Show("Установлена актуальная версия CloudBrowser.", Title);
                        return 0;
                    }
                    if (MessageBox.Show("Загрузить CloudBrowser " + version + " (сборка " + build + ")?", Title,
                        MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 0;
                }
                Directory.CreateDirectory(stage);
                var files = Download(release, stage);
                if (verify) return 0;
                while (BrowserOpen()) {
                    if (MessageBox.Show("Закройте CloudBrowser через Alt+F4, затем нажмите «Повторить».", Title,
                        MessageBoxButtons.RetryCancel) != DialogResult.Retry) return 0;
                }
                if (IsNew(version, build)) Install(stage, files);
                MessageBox.Show("Обновление установлено. Можно запустить CloudBrowser.", Title);
                return 0;
            } catch (Exception e) {
                if (!verify) MessageBox.Show("Не удалось обновить CloudBrowser.\n" + e.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            } finally {
                Clean(stage);
            }
        }
    }
}
