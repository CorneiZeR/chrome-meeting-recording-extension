/**
 * @file content/MeetingProviderAdapter.ts
 *
 * Provider adapter contract used by the transcript collector so Meet-specific
 * DOM selectors stay isolated from the generic collection pipeline.
 */

import type { MeetingProviderInfo } from '../shared/provider';

export type CaptionBlockData = {
  key: string;
  speakerName: string;
  textNode: HTMLElement;
};

export type MeetingLifecycleState = 'active' | 'ended' | 'unknown';

export interface MeetingProviderAdapter {
  getProviderInfo(location: Location, root: ParentNode): MeetingProviderInfo;
  findCaptionsRegion(root: ParentNode): HTMLElement | null;
  /** The captions on/off control, so captions can be enabled without the user. */
  findCaptionsToggle(root: ParentNode): HTMLElement | null;
  /**
   * The control that reveals the captions on/off toggle when the provider keeps
   * it behind a menu, or `null` when the toggle sits in the call controls
   * directly. Clicking it is expected to toggle that menu open and shut.
   */
  findCaptionsMenuTrigger(root: ParentNode): HTMLElement | null;
  collectCaptionBlocks(node: Node): HTMLElement[];
  getCaptionBlockData(block: HTMLElement): CaptionBlockData | null;
  getMeetingLifecycleState(root: ParentNode): MeetingLifecycleState;
}
