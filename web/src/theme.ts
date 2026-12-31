// Identité visuelle de Quable, sur Mantine : les valeurs viennent du thème « quable » du design system public
// @quable/ui (npm) — couleur de marque, gris, couleurs d'état, police Poppins, tailles de texte, rayons, ombres.
// Les mêmes jetons sont exposés en variables CSS --q-* (quable.css) pour les styles propres à l'application.
import { createTheme, type CSSVariablesResolver, type MantineColorsTuple } from '@mantine/core'

// Gammes 50 → 900 du design system (Mantine attend dix teintes ; la teinte 6 est la 600, celle des boutons).
const brand: MantineColorsTuple = ['#eef6ff', '#e0eeff', '#c7dffe', '#a6c7fb', '#82a8f7', '#6487f0', '#556ee6', '#394fc9', '#3144a2', '#2f3f80']
const gray: MantineColorsTuple = ['#f9fafb', '#f2f4f7', '#e4e7ec', '#d0d5dd', '#98a2b3', '#667085', '#475467', '#344054', '#182230', '#101828']
const error: MantineColorsTuple = ['#fef2f2', '#fde3e3', '#fdcbcb', '#faa7a7', '#f46a6a', '#eb4848', '#d82a2a', '#b52020', '#961e1e', '#7d1f1f']
const success: MantineColorsTuple = ['#edfcf5', '#d3f8e5', '#abefd0', '#74e1b6', '#34c38f', '#19b07e', '#0c8f66', '#067647', '#0a5b44', '#0a4a39']
const warning: MantineColorsTuple = ['#fff8ed', '#ffefd4', '#ffdba9', '#ffc072', '#fe9b39', '#fd7e14', '#ee6108', '#c54909', '#9c3910', '#7e3110']

export const theme = createTheme({
  // Les couleurs nommées de l'application (blue, red, green…) prennent les teintes de Quable.
  colors: { quable: brand, blue: brand, indigo: brand, gray, dark: [...gray].reverse() as unknown as MantineColorsTuple, red: error, green: success, teal: success, orange: warning, yellow: warning },
  primaryColor: 'quable',
  primaryShade: 6,
  black: '#101828',
  fontFamily: 'Poppins, Arial, sans-serif',
  fontFamilyMonospace: '"Source Code Pro", ui-monospace, monospace',
  // Corps de texte à 13 px, comme le body-md de Quable ; 12 px pour les boutons et les petits textes.
  fontSizes: { xs: '11px', sm: '12px', md: '13px', lg: '14px', xl: '16px' },
  lineHeights: { xs: '1.1', sm: '1.34', md: '1.54', lg: '1.43', xl: '1.5' },
  headings: {
    fontFamily: 'Poppins, Arial, sans-serif',
    fontWeight: '600',
    sizes: {
      h1: { fontSize: '24px', lineHeight: '1.34', fontWeight: '700' },
      h2: { fontSize: '20px', lineHeight: '1.2' },
      h3: { fontSize: '16px', lineHeight: '1.5' },
      h4: { fontSize: '14px', lineHeight: '1.43' },
      h5: { fontSize: '13px', lineHeight: '1.54' },
      h6: { fontSize: '12px', lineHeight: '1.34' }
    }
  },
  radius: { xs: '2px', sm: '4px', md: '6px', lg: '8px', xl: '12px' },
  defaultRadius: 'sm',
  spacing: { xs: '8px', sm: '12px', md: '16px', lg: '20px', xl: '24px' },
  shadows: {
    xs: '0 1px 2px 0 #1018280d',
    sm: '0 1px 3px 0 #1018281a, 0 1px 2px -1px #1018281a',
    md: '0 4px 8px -2px #1018281a, 0 2px 4px -2px #1018280f',
    lg: '0 4px 6px -2px #10182808, 0 12px 16px -4px #10182814',
    xl: '0 8px 8px -4px #10182808, 0 20px 24px -4px #10182814'
  },
  focusRing: 'auto',
  components: {
    // Boutons de Quable : compacts, sans majuscules, texte de 12 px en graisse moyenne, coins de 4 px.
    // 28 à 30 px de haut, comme « New classification » du PIM Quable.
    Button: { defaultProps: { size: 'xs' }, styles: { root: { fontWeight: 500, fontSize: '12px' } } },
    Card: { defaultProps: { radius: 'lg' } },
    Modal: { defaultProps: { radius: 'lg' } },
    Badge: { styles: { root: { textTransform: 'none', fontWeight: 500 } } },
    // Tableaux de Quable : en-têtes en 12 px semi-gras, lignes hautes (56 px), texte de 13 px.
    Table: { defaultProps: { verticalSpacing: 'md', horizontalSpacing: 'md' }, styles: { th: { color: '#475467', fontWeight: 600, fontSize: '12px' }, td: { fontSize: '13px' } } }
  }
})

/** Couleurs de texte et de fond de Quable, à la place de celles de Mantine. */
export const resolver: CSSVariablesResolver = () => ({
  variables: {},
  light: {
    '--mantine-color-text': '#101828',
    '--mantine-color-body': '#ffffff',
    '--mantine-color-dimmed': '#667085',
    '--mantine-color-default-border': '#d0d5dd',
    '--mantine-color-placeholder': '#98a2b3',
    '--mantine-color-anchor': '#556ee6'
  },
  dark: {}
})
