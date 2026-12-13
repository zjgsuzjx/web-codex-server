import { createRoot } from 'react-dom/client';
import App from './app/App.tsx';
import SharePage from './features/chat/components/SharePage.tsx';
import './style.css';
import './workspace-toolbar.css';

const root = document.getElementById('root');
if (!root) throw new Error('Application root is missing');
createRoot(root).render(location.pathname.startsWith('/share/') ? <SharePage /> : <App />);
