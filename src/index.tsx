import React from 'react';
import type { Root } from 'react-dom/client';
import App from './App';
import { PwaProvider } from './Pwa';
import { configurePlatform, type ShelfPlatform } from './web-sdk/platform';
import './web-ui-kit/styles.css';

export type { ShelfPlatform };

// Dashboard entry for hosts other than index.html (the extension new-tab page):
// configures the platform, then renders the same tree as main.tsx into a root
// the host created. Importing this module also loads the dashboard styles.
export function mountShelfApp(root: Root, platform: ShelfPlatform) {
  configurePlatform(platform);
  root.render(<React.StrictMode><PwaProvider><App /></PwaProvider></React.StrictMode>);
}
