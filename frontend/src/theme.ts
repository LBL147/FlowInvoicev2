import type { ThemeConfig } from "antd";

const NAVY = "#10283c";
const TEAL = "#00786c";

/** 全局视觉参数。Ant Design 同时输出 CSS 变量，布局与业务组件共享一套颜色和尺寸。 */
export const theme: ThemeConfig = {
  cssVar: { key: "flow" },
  token: {
    colorPrimary: TEAL,
    colorPrimaryHover: "#128c80",
    colorPrimaryBg: "#e2f6f1",
    colorLink: TEAL,
    colorLinkHover: "#00594f",
    colorInfo: "#245fb7",
    colorInfoBg: "#edf4ff",
    colorSuccess: "#14734a",
    colorSuccessBg: "#e5f7ee",
    colorWarning: "#955300",
    colorWarningBg: "#fff3d9",
    colorError: "#bc303c",
    colorErrorBg: "#fff0f1",
    colorText: "#192f42",
    colorTextHeading: NAVY,
    colorTextSecondary: "#53687b",
    colorTextPlaceholder: "#61758a",
    colorBorder: "#cbd7df",
    colorBorderSecondary: "#dfe7ec",
    colorBgLayout: "#f3f6f9",
    fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
    fontSize: 14, fontSizeHeading1: 26, fontSizeHeading2: 20, fontSizeHeading3: 17,
    sizeUnit: 4, padding: 16, paddingLG: 24, margin: 16, marginLG: 24,
    borderRadius: 6, borderRadiusLG: 12,
    controlHeight: 38, controlHeightLG: 46, controlHeightSM: 30,
    boxShadowTertiary: "0 2px 6px rgba(16,40,60,.04)",
    boxShadowSecondary: "0 10px 36px rgba(16,40,60,.14)",
  },
  components: {
    Layout: { siderBg: NAVY, headerBg: "#fff", headerHeight: 68, headerPadding: "0 24px" },
    Menu: {
      darkItemBg: NAVY, darkItemColor: "#d1dee7", darkItemSelectedBg: TEAL,
      darkItemHoverBg: "#213f55", itemHeight: 46, itemMarginInline: 12, itemMarginBlock: 6,
      itemBorderRadius: 8, iconSize: 18, iconMarginInlineEnd: 13, collapsedIconSize: 19,
    },
    Button: { fontWeight: 500, primaryShadow: "none", defaultShadow: "none" },
    Card: { headerFontSize: 17, headerHeight: 60, headerPadding: 24, bodyPadding: 24 },
    Table: {
      headerBg: "#f5f8fa", headerColor: "#41576b", headerSplitColor: "transparent",
      rowHoverBg: "#f2faf8", cellPaddingBlock: 15, cellPaddingInline: 16,
    },
    Form: { labelFontSize: 14, itemMarginBottom: 20 },
    Modal: { titleFontSize: 18, borderRadiusLG: 12 },
    Drawer: { paddingLG: 24, fontSizeLG: 18 },
  },
};
