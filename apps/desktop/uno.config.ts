import { defineConfig, presetIcons, presetUno, presetTypography } from 'unocss'

/**
 * panel-* 映射到 slslog / Vben HSL 设计令牌（design-tokens/*.css）
 * 保留 panel 前缀以兼容现有视图；亮/暗由 html.dark 切换变量取值
 */
export default defineConfig({
  presets: [
    presetUno({ dark: 'class' }),
    presetIcons({
      scale: 1.2,
      warn: true,
    }),
    presetTypography(),
  ],
  theme: {
    colors: {
      panel: {
        bg: 'hsl(var(--background) / <alpha-value>)',
        surface: 'hsl(var(--card) / <alpha-value>)',
        deep: 'hsl(var(--background-deep) / <alpha-value>)',
        border: 'hsl(var(--border) / <alpha-value>)',
        accent: 'hsl(var(--primary) / <alpha-value>)',
        muted: 'hsl(var(--muted-foreground) / <alpha-value>)',
        text: 'hsl(var(--foreground) / <alpha-value>)',
        danger: 'hsl(var(--destructive) / <alpha-value>)',
        success: 'hsl(var(--success) / <alpha-value>)',
        warning: 'hsl(var(--warning) / <alpha-value>)',
        'on-accent': 'hsl(var(--primary-foreground) / <alpha-value>)',
        popover: 'hsl(var(--popover) / <alpha-value>)',
      },
    },
    boxShadow: {
      sm: 'var(--shadow-sm)',
      md: 'var(--shadow-md)',
      lg: 'var(--shadow-lg)',
    },
    borderRadius: {
      DEFAULT: 'var(--radius)',
    },
  },
})
