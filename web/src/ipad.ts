// iPad home-screen web app: fill the whole screen.
//
// Installed on an iPad (iPadOS 26), the web app is drawn from the very top of the screen,
// under the status bar and its soft blur, but the page is told the screen is a strip
// shorter than it is. The app then stops above the bottom edge (an empty band there) while
// its top sits in the blur. WebKit has long-standing reports of this bottom gap for
// standalone apps with viewport-fit=cover (bugs.webkit.org 237961, 301108).
//
// The fix here measures that strip — the real screen height minus the height the page was
// given — and, when it's a status-bar-sized strip, makes the page that much taller and moves
// the content down by the same amount: below the blur, down to the bottom edge.
//
// Only on an iPad, only as an installed app, only full screen (not Split View / a window).
// iPhones are left alone: there iOS puts a solid bar behind the status bar and starts the
// page below it, which already looks right.

const MAX_GAP = 80; // a status-bar-sized strip; more than that is the keyboard or a window

let gap = 0;

export const isIpad = (): boolean => navigator.maxTouchPoints > 1 && /iPad|Macintosh/.test(navigator.userAgent);
export const isStandalone = (): boolean =>
    window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

function vhPixels(): number {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:100vh;visibility:hidden;pointer-events:none';
    document.body.appendChild(probe);
    const px = probe.getBoundingClientRect().height;
    probe.remove();
    return px;
}

function apply(g: number): void {
    if (g === gap) return;
    gap = g;
    const html = document.documentElement;
    html.style.setProperty('--pc-ipad-gap', `${g}px`);
    html.classList.toggle('pc-ipad-gap', g > 0);
    window.dispatchEvent(new Event('resize')); // let the charts re-measure
}

function measure(): void {
    const landscape = window.innerWidth > window.innerHeight;
    const long = Math.max(screen.width, screen.height);
    const short = Math.min(screen.width, screen.height);
    const [w, h] = landscape ? [long, short] : [short, long];
    // Split View, Slide Over or a resizable window: the screen size says nothing then.
    if (Math.abs(window.innerWidth - w) > 2) return apply(0);
    const g = Math.round(Math.max(h - window.innerHeight, vhPixels() - window.innerHeight));
    if (g < 0 || g > MAX_GAP) return; // keyboard open, or something else: keep what we had
    apply(g);
}

/** What the correction is doing, for the About box. */
export function displayInfo(): string {
    return (
        `Screen ${screen.width}×${screen.height}, page ${window.innerWidth}×${window.innerHeight}` +
        `, iPad ${isIpad() ? 'yes' : 'no'}, installed ${isStandalone() ? 'yes' : 'no'}, correction ${gap}px`
    );
}

export function fixIpadStandalone(): void {
    if (!isIpad() || !isStandalone()) return;
    measure();
    window.addEventListener('resize', () => {
        // our own 'resize' re-dispatch lands here too; measuring again is harmless
        requestAnimationFrame(measure);
    });
    window.addEventListener('orientationchange', () => setTimeout(measure, 350));
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && setTimeout(measure, 100));
}
