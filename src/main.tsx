import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { PwaProvider } from './Pwa';
import './web-ui-kit/styles.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode><PwaProvider><App /></PwaProvider></React.StrictMode>,
);
