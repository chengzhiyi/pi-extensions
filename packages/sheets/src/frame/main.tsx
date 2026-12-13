import React from 'react';
import { createRoot } from 'react-dom/client';
import './frame.css';
import { App } from './App.tsx';
import { connectHost } from './host.ts';

connectHost();

const rootEl = document.getElementById('app');
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
