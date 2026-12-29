
import React from 'react';
import ReactDOM from 'react-dom/client';
import { Analytics } from '@vercel/analytics/react';
import { GoogleOAuthProvider } from '@react-oauth/google';
import App from './App';
import { AuthProvider } from './contexts/AuthContext';
import { CreditProvider } from './contexts/CreditContext';
import { TechEditJobProvider } from './contexts/TechEditJobContext';
import { getGoogleOAuthClientId } from './auth/googleConfig';
import { HomepagePrototypePage } from './components/prototype/homepage/HomepagePrototypePage';
import { AnalyticsConsentBanner } from './components/AnalyticsConsentBanner';
import { initAnalytics } from './services/analytics';
import { redactAccountToken } from './services/webAnalytics';
import './src/index.css';

initAnalytics();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const isHomepagePrototype = (): boolean => {
  if (import.meta.env.PROD) return false;
  return new URLSearchParams(window.location.search).get('prototype') === 'homepage';
};

const googleClientId = getGoogleOAuthClientId();

const appTree = isHomepagePrototype() ? (
  <HomepagePrototypePage />
) : (
  <AuthProvider>
    <CreditProvider>
      <TechEditJobProvider>
        <div className="flex h-dvh flex-col">
          <AnalyticsConsentBanner />
          <div className="min-h-0 min-w-0 flex-1 overflow-auto">
            <App />
          </div>
        </div>
      </TechEditJobProvider>
    </CreditProvider>
  </AuthProvider>
);

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    {/* Cookieless Vercel Web Analytics — independent of PostHog consent.
        Off Vercel (e.g. GitHub Pages) the insights script 404s, logs once, and collects nothing. */}
    <Analytics beforeSend={redactAccountToken} />
    {googleClientId ? (
      // Keep the Google iframe text in sync with the custom English "Sign in" overlay on landing.
      <GoogleOAuthProvider clientId={googleClientId} locale="en">
        {appTree}
      </GoogleOAuthProvider>
    ) : (
      appTree
    )}
  </React.StrictMode>
);
