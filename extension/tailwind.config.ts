import type { Config } from 'tailwindcss';
import colors from 'tailwindcss/colors';

export default {
  content: ['./src/**/*.{ts,tsx,html}'],
  // Le thème sombre est piloté par une classe "dark" posée sur la racine du
  // panneau (dans le Shadow DOM) ou sur <html> dans la popup.
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        accent: colors.indigo,
        canvas: '#FAFAF9',
        night: '#0A0A0C',
        'night-raised': '#121216',
      },
      fontFamily: {
        sans: [
          '"Inter Variable"',
          'Inter',
          'ui-sans-serif',
          'system-ui',
          '-apple-system',
          '"Segoe UI"',
          'Roboto',
          'sans-serif',
        ],
      },
      boxShadow: {
        panel: '0 1px 2px rgba(16,16,20,0.04), 0 8px 24px -6px rgba(16,16,20,0.12), 0 24px 48px -12px rgba(16,16,20,0.10)',
        'panel-dark': '0 1px 2px rgba(0,0,0,0.4), 0 8px 24px -6px rgba(0,0,0,0.5), 0 24px 48px -12px rgba(0,0,0,0.45)',
        soft: '0 1px 2px rgba(16,16,20,0.05)',
      },
      keyframes: {
        shimmer: { '100%': { transform: 'translateX(100%)' } },
        ping2: { '75%, 100%': { transform: 'scale(2.2)', opacity: '0' } },
      },
      animation: {
        shimmer: 'shimmer 1.4s infinite',
        ping2: 'ping2 1.6s cubic-bezier(0,0,0.2,1) infinite',
      },
    },
  },
  plugins: [],
} satisfies Config;
