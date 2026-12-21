/**
 * PostCSS : Tailwind + Autoprefixer + conversion rem -> px.
 *
 * Le panneau est injecté dans des pages tierces : les unités "rem" y
 * dépendraient de la taille de police de la page hôte (ex. html{font-size:62.5%})
 * et casseraient l'interface. On convertit donc toutes les valeurs rem en px.
 */
const remToPx = () => ({
  postcssPlugin: 'quickanswer-rem-to-px',
  Declaration(decl) {
    if (decl.value && decl.value.includes('rem')) {
      decl.value = decl.value.replace(/(-?\d*\.?\d+)rem\b/g, (_, n) => `${parseFloat((Number(n) * 16).toFixed(3))}px`);
    }
  },
});
remToPx.postcss = true;

export default {
  plugins: [
    (await import('tailwindcss')).default({ config: './tailwind.config.ts' }),
    (await import('autoprefixer')).default(),
    remToPx(),
  ],
};
