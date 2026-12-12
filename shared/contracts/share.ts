export interface ShareLink {
  token: string;
  updated: number;
}
export interface SharedMessage {
  role: 'user' | 'answer' | 'process';
  text: string;
}
export interface SharedChat {
  title: string;
  updated: number;
  messages: SharedMessage[];
}
