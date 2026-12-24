/** The page around the app: the theme button and the copy button of the command line section. */

const THEME_KEY = 'pixback-theme'; // also read by the inline script in index.html, before first paint
const root = document.documentElement;
const themeButton = document.getElementById('theme');
const copyButton = document.getElementById('copy-command');
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function otherTheme() {
  const current = root.dataset.theme ?? (systemDark.matches ? 'dark' : 'light');
  return current === 'dark' ? 'light' : 'dark';
}

function labelThemeButton() {
  const other = otherTheme();
  themeButton.textContent = other === 'dark' ? 'Dark' : 'Light';
  themeButton.setAttribute('aria-label', `${themeButton.textContent} theme`);
}

themeButton.addEventListener('click', () => {
  root.dataset.theme = otherTheme();
  try {
    localStorage.setItem(THEME_KEY, root.dataset.theme);
  } catch { /* storage is blocked: the choice lasts for this visit */ }
  labelThemeButton();
});
systemDark.addEventListener('change', labelThemeButton);
labelThemeButton();

copyButton.addEventListener('click', async () => {
  const command = document.getElementById('command');
  try {
    await navigator.clipboard.writeText(command.textContent);
    copyButton.textContent = 'Copied';
    setTimeout(() => { copyButton.textContent = 'Copy'; }, 1500);
  } catch {
    // No clipboard access: select the text so that Ctrl+C works.
    window.getSelection().selectAllChildren(command);
  }
});
