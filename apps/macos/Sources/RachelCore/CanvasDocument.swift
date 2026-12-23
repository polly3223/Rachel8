import Foundation

/// Prepares untrusted canvas HTML for a local web view: no network, no external resources, and the
/// app's light or dark theme. Mirrors what the Telegram Mini App does with the same documents.
public enum CanvasDocument {
    public static let policy =
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
        + "img-src data:; font-src data:; form-action 'none'; base-uri 'none'"
    public static let openLinkMessage = "rachel-canvas-open-link"
    public static let messageHandler = "rachelCanvas"

    public static func build(_ html: String, isDark: Bool) -> String {
        let theme = isDark ? "dark" : "light"
        let head =
            #"<meta http-equiv="Content-Security-Policy" content="\#(policy)">"#
            + #"<meta name="color-scheme" content="\#(theme)">"#
            + "<style>:root{color-scheme:\(theme);}</style>"
        guard let open = html.range(of: #"<html\b[^>]*>"#, options: [.regularExpression, .caseInsensitive])
        else {
            return #"<!doctype html><html lang="en" data-theme="\#(theme)"><head>"#
                + #"<meta charset="utf-8">\#(head)</head><body>\#(html)</body></html>"#
        }
        let attributes = html[open].dropFirst("<html".count).dropLast()
            .replacingOccurrences(
                of: #"\sdata-theme\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)"#, with: "",
                options: [.regularExpression, .caseInsensitive])
        // The policy goes first in the document, so nothing in it can load before it applies.
        return #"<!doctype html><html\#(attributes) data-theme="\#(theme)"><head>\#(head)</head>"#
            + html[open.upperBound...]
    }

    /// Switches the theme in place, which keeps scroll position and any state in the page.
    public static func themeScript(isDark: Bool) -> String {
        let theme = isDark ? "dark" : "light"
        return "document.documentElement.setAttribute('data-theme','\(theme)');"
            + "document.documentElement.style.colorScheme='\(theme)';"
    }

    /// Runs in an isolated world the page cannot reach. Links leave only after a real user action.
    public static let linkScript = """
        (() => {
          const open = (url) => {
            if (!/^https?:\\/\\//i.test(url)) return;
            if (navigator.userActivation && !navigator.userActivation.isActive) return;
            window.webkit.messageHandlers.\(messageHandler).postMessage({ type: "\(openLinkMessage)", url });
          };
          document.addEventListener("click", (event) => {
            const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
            const url = link ? link.getAttribute("href") || "" : "";
            if (!/^https?:\\/\\//i.test(url)) return;
            event.preventDefault();
            open(url);
          }, true);
          window.addEventListener("message", (event) => {
            const data = event.data;
            if (data && data.type === "\(openLinkMessage)" && typeof data.url === "string") open(data.url);
          });
        })();
        """

    /// Only ordinary web links may leave the app.
    public static func externalURL(_ raw: String) -> URL? {
        guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(),
            scheme == "http" || scheme == "https", url.host?.isEmpty == false
        else { return nil }
        return url
    }
}
