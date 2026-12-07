// Backtest Beast entry (Vite input "backtestBeast" -> /backtest-beast/).
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './backtest.css';
import App from './App.jsx';

document.documentElement.classList.add('dark');

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
