import type { ComposerTranslation } from "vue-i18n";

export interface ListItem {
  avatar: string;
  title: string;
  datetime: string;
  type: string;
  description: string;
  status?: "primary" | "success" | "warning" | "info" | "danger";
  extra?: string;
}

export interface TabItem {
  key: string;
  name: string;
  list: ListItem[];
  emptyText: string;
}

/** 通知/消息/待办为演示数据，渲染时按当前语言生成，切换语言后可即时刷新 */
export function createNoticesData(t: ComposerTranslation): TabItem[] {
  return [
    {
      key: "1",
      name: t("shell.notice.tabs.notice"),
      list: [],
      emptyText: t("shell.notice.empty.notice")
    },
    {
      key: "2",
      name: t("shell.notice.tabs.message"),
      list: [
        {
          avatar: "https://xiaoxian521.github.io/hyperlink/svg/smile1.svg",
          title: t("shell.notice.items.messageCommentTitle"),
          description: t("shell.notice.items.messageCommentDescription"),
          datetime: t("shell.notice.items.messageCommentTime"),
          type: "2"
        },
        {
          avatar: "https://xiaoxian521.github.io/hyperlink/svg/smile2.svg",
          title: t("shell.notice.items.messageReplyTitle"),
          description: t("shell.notice.items.messageReplyDescription"),
          datetime: t("shell.notice.items.messageReplyTime"),
          type: "2"
        },
        {
          avatar: "https://xiaoxian521.github.io/hyperlink/svg/smile5.svg",
          title: t("shell.notice.items.messageLongTitle"),
          description: t("shell.notice.items.messageLongDescription"),
          datetime: t("shell.notice.items.messageLongTime"),
          type: "2"
        }
      ],
      emptyText: t("shell.notice.empty.message")
    },
    {
      key: "3",
      name: t("shell.notice.tabs.todo"),
      list: [
        {
          avatar: "",
          title: t("shell.notice.items.todoUrgentTitle"),
          description: t("shell.notice.items.todoUrgentDescription"),
          datetime: "",
          extra: t("shell.notice.items.todoUrgentExtra"),
          status: "danger",
          type: "3"
        },
        {
          avatar: "",
          title: t("shell.notice.items.todoReleaseTitle"),
          description: t("shell.notice.items.todoReleaseDescription"),
          datetime: "",
          extra: t("shell.notice.items.todoReleaseExtra"),
          status: "warning",
          type: "3"
        },
        {
          avatar: "",
          title: t("shell.notice.items.todoFeatureTitle"),
          description: t("shell.notice.items.todoFeatureDescription"),
          datetime: "",
          extra: t("shell.notice.items.todoFeatureExtra"),
          type: "3"
        },
        {
          avatar: "",
          title: t("shell.notice.items.todoTaskTitle"),
          description: t("shell.notice.items.todoTaskDescription"),
          datetime: "",
          extra: t("shell.notice.items.todoTaskExtra"),
          status: "info",
          type: "3"
        }
      ],
      emptyText: t("shell.notice.empty.todo")
    }
  ];
}