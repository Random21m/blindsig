// Ambient browser and extension APIs used by blindsig that are not in the standard DOM lib.

interface NostrExtension {
  getPublicKey(): Promise<string>;
  signEvent(ev: any): Promise<any>;
  nip04?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt(pubkey: string, ciphertext: string): Promise<string>;
  };
  nip44?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt(pubkey: string, ciphertext: string): Promise<string>;
  };
}

interface NDEFRecordLike {
  recordType: string;
  mediaType?: string;
  encoding?: string;
  lang?: string;
  data?: any;
}

interface NDEFReadingEvent extends Event {
  message: { records: NDEFRecordLike[] };
}

interface NDEFReaderLike {
  onreading: ((ev: NDEFReadingEvent) => void) | null;
  scan(opts?: { signal?: AbortSignal }): Promise<void>;
  write(msg: { records: NDEFRecordLike[] }): Promise<void>;
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue: string }>>;
}

interface Window {
  nostr?: NostrExtension;
  eruda?: { init(): void; destroy(): void };
  NDEFReader?: new () => NDEFReaderLike;
  BarcodeDetector?: new (opts?: { formats?: string[] }) => BarcodeDetectorLike;
  webkitAudioContext?: typeof AudioContext;
}

interface Navigator {
  standalone?: boolean;
  audioSession?: { type: string };
}

declare var globalThis: typeof window & { Buffer?: any };
