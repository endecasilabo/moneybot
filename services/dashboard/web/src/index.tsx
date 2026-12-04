import './assets/css/App.css';
import ReactDOM from 'react-dom/client';
// HashRouter: the FastAPI server has no SPA fallback, so routes live after "#".
import { HashRouter } from 'react-router-dom';

import App from './App';

const root = ReactDOM.createRoot(document.getElementById('root') as HTMLElement);

root.render(
	<HashRouter>
		<App />
	</HashRouter>
);

// PWA. The worker caches the app shell only. Production builds over HTTPS, like Cloud Run.
if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
	window.addEventListener('load', () => navigator.serviceWorker.register('/service-worker.js'));
}
