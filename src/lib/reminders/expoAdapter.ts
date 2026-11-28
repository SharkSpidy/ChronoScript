// The only file that imports expo-notifications. Everything else is platform-agnostic and tested without it.
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { ACTION_DONE, ACTION_JOIN, ACTION_SNOOZE_1H } from './actions';
import type { Channel } from './policy';
import type { NotificationsPort, ScheduleRequest } from './scheduler';

export const CHANNEL_IDS: Record<Channel, string> = {
  critical: 'chrono-critical',
  standard: 'chrono-standard',
  quiet: 'chrono-quiet',
  alarm: 'chrono-alarm',
};

/** Call once at app start (before any scheduling). Android channel settings are immutable after first creation. */
export async function configureNotifications(): Promise<void> {
  // Show banners while the app is foregrounded too — alerts are the whole point.
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false,
    }),
  });

  if (Platform.OS === 'android') {
    const I = Notifications.AndroidImportance;
    await Notifications.setNotificationChannelAsync(CHANNEL_IDS.critical, {
      name: 'Critical deadlines', importance: I.MAX, vibrationPattern: [0, 400, 200, 400], enableVibrate: true,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    });
    await Notifications.setNotificationChannelAsync(CHANNEL_IDS.standard, { name: 'Reminders', importance: I.HIGH });
    await Notifications.setNotificationChannelAsync(CHANNEL_IDS.quiet, { name: 'Routine (quiet)', importance: I.LOW });
    await Notifications.setNotificationChannelAsync(CHANNEL_IDS.alarm, {
      name: 'Alarms', importance: I.MAX, vibrationPattern: [0, 600, 300, 600, 300, 600], enableVibrate: true,
    });
  }

  const done = { identifier: ACTION_DONE, buttonTitle: 'Done', options: { opensAppToForeground: false } };
  const snooze = { identifier: ACTION_SNOOZE_1H, buttonTitle: 'Snooze 1h', options: { opensAppToForeground: false } };
  const join = { identifier: ACTION_JOIN, buttonTitle: 'Join', options: { opensAppToForeground: true } };
  await Notifications.setNotificationCategoryAsync('chrono.task', [done, snooze]);
  await Notifications.setNotificationCategoryAsync('chrono.meeting', [snooze, done]);
  await Notifications.setNotificationCategoryAsync('chrono.meeting.online', [join, snooze]);
  await Notifications.setNotificationCategoryAsync('chrono.alarm', [snooze, done]);
}

export async function ensureNotificationPermission(): Promise<boolean> {
  const cur = await Notifications.getPermissionsAsync();
  if (cur.granted) return true;
  const req = await Notifications.requestPermissionsAsync({ ios: { allowAlert: true, allowSound: true, allowBadge: false } });
  return req.granted;
}

export const expoNotificationsPort: NotificationsPort = {
  async schedule(req: ScheduleRequest) {
    const T = Notifications.SchedulableTriggerInputTypes;
    const channelId = CHANNEL_IDS[req.channel];
    const trigger =
      req.trigger.type === 'date' ? { type: T.DATE, date: new Date(req.trigger.at), channelId }
      : req.trigger.type === 'daily' ? { type: T.DAILY, hour: req.trigger.hour, minute: req.trigger.minute, channelId }
      : { type: T.WEEKLY, weekday: req.trigger.weekday, hour: req.trigger.hour, minute: req.trigger.minute, channelId };
    await Notifications.scheduleNotificationAsync({
      identifier: req.identifier,
      content: {
        title: req.title, body: req.body, data: req.data, categoryIdentifier: req.categoryIdentifier,
        sound: true,
        // iOS: let critical/alarm break through Focus modes that the user allowed time-sensitive for.
        interruptionLevel: req.channel === 'critical' || req.channel === 'alarm' ? 'timeSensitive' : 'active',
      },
      trigger,
    });
  },
  cancel: (id) => Notifications.cancelScheduledNotificationAsync(id),
  async listScheduled() {
    const all = await Notifications.getAllScheduledNotificationsAsync();
    return all.map((n) => ({ identifier: n.identifier, data: n.content.data as Record<string, unknown> | undefined }));
  },
};
