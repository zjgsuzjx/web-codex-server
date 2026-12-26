export interface ShareLink {
  token: string;
  updated: number;
}
export interface SharedFile {
  id: string;
  name: string;
  size: number;
  image: boolean;
  href?: string;
}
export interface ShareReview {
  review: string;
  files: { name: string; size: number }[];
  missing: string[];
}
export interface SharedMessage {
  role: 'user' | 'answer' | 'process';
  text: string;
  files?: SharedFile[];
}
export interface SharedChat {
  scope?: 'answer' | 'thread';
  title: string;
  updated: number;
  messages: SharedMessage[];
}
