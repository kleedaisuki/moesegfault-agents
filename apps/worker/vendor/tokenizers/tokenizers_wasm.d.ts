/* tslint:disable */
/* eslint-disable */
/**
 * Override [`Tokenizer.encode`] settings. Omitted values default to the tokenizer's defaults / config
 */
export interface EncodeOptions {
    /**
     * Whether the post-processor adds its special tokens, such as `[CLS]` and `[SEP]`.
     * Defaults to `true` when omitted.
     */
    addSpecialTokens?: boolean;
    /**
     * Whether a special token written in the text goes through the model (`true`) or becomes its
     * added-vocabulary id.
     * Defaults to `false` when omitted.
     */
    encodeSpecialTokens?: boolean;
    /**
     * Padding for this call, replacing the tokenizer's configured padding.
     * `false` disables padding.
     * Defaults to the tokenizer's config when omitted.
     */
    padding?: false | PaddingOptions;
    /**
     * Truncation for this call, replacing the tokenizer's configured truncation.
     * `false` disables truncation.
     * Defaults to the tokenizer's config when omitted.
     */
    truncation?: false | TruncationOptions;
}

/**
 * Padding for one call. It replaces the tokenizer's configured padding as a whole, so a field
 * left out takes the value noted on the field, not the configured one.
 */
export interface PaddingOptions {
    /**
     * `right` when left out, or `left`: whether padding tokens are appended to the right or
     * prepended to the left of encoded tokens.
     */
    direction?: Direction;
    /**
     * The id of the padding token. `0` when left out.
     */
    padId?: number;
    /**
     * The type id of the padding token. `0` when left out.
     */
    padTypeId?: number;
    /**
     * The text of the padding token. `[PAD]` when left out.
     */
    padToken?: string;
    /**
     * Pads every encoding to exactly this many tokens. Left out, pads each batch to its longest
     * item.
     */
    length?: number;
    /**
     * Rounds the padded length up to a multiple of this.
     */
    padToMultipleOf?: number;
}

/**
 * Truncation for one call. It replaces the tokenizer's configured truncation as a whole, so a
 * field left out takes the value noted on the field, not the configured one.
 */
export interface TruncationOptions {
    /**
     * The maximum number of tokens, including special tokens, to keep. Encodings with more tokens
     * get truncated.
     */
    maxLength: number;
    /**
     * `longest_first` when left out, `only_first` or `only_second`: which sequence of a pair is
     * truncated.
     */
    strategy?: Strategy;
    /**
     * `right` when left out, or `left`: whether to truncate tokens at the end of the sequence or
     * at its beginning.
     */
    direction?: Direction;
}

export interface PretrainedOptions {
    /**
     * The git revision to download the file from: commit ID, branch name or tag name.
     * Defaults to `"main"` when omitted.
     */
    revision?: string;
    /**
     * An optional HF access token (looks like `hf_xxxx`) to authenticate the download call.
     * Required to download files from private or gated repositories.
     */
    token?: string;
    /**
     * The folder of the repo that holds `tokenizer.json`.
     * Defaults to the repo root when omitted.
     */
    subfolder?: string;
    /**
     * The URL to download from.
     * Defaults to `"https://huggingface.co"` when omitted.
     */
    hubUrl?: string;
    /**
     * An optional override of the `fetch` function.
     * Defaults to the global `fetch` when omitted.
     */
    fetch?: typeof globalThis.fetch;
}

export type Direction = "left" | "right";

export type Strategy = "longest_first" | "only_first" | "only_second";


/**
 * A tokenizer loaded from a `tokenizer.json`.
 *
 * It lives in WebAssembly memory, which the garbage collector frees once the tokenizer is unreachable.
 * To free it right away, call {@link Tokenizer.free | free()} or declare it with `using`.
 *
 * @example
 * ```ts
 * using tokenizer = Tokenizer.from_json(json);
 * const ids = tokenizer.encode("Hello world");
 * ```
 */
export class Tokenizer {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Decodes token ids back into text.
     *
     * @param ids - The ids to convert. Can be the result of {@link Tokenizer.encode}.
     * @param skip_special_tokens - Whether special tokens are ignored. `true` when not specified.
     * @returns The decoded text.
     */
    decode(ids: Uint32Array, skip_special_tokens?: boolean | null): string;
    /**
     * Converts token ids to their tokens. This does not run the decoder, so each token keeps its
     * spelling in the vocabulary: a byte-level BPE token reads `Ġworld`, not ` world`.
     *
     * @param ids - The ids to convert. Can be the result of {@link Tokenizer.encode}.
     * @param skip_special_tokens - Whether special tokens are ignored. `false` when not specified.
     * @returns The token of each id found in the vocabulary. Ids not in the vocabulary are dropped.
     */
    decode_tokens(ids: Uint32Array, skip_special_tokens?: boolean | null): string[];
    /**
     * Encodes the given text to token ids.
     *
     * @param text - The text to encode into tokens.
     * @param options - Settings for this call: whether to add special tokens, padding or
     * truncation. Defaults to the tokenizer's config. See {@link EncodeOptions}.
     * @returns The token ids.
     * @throws If the options do not match {@link EncodeOptions}.
     */
    encode(text: string, options?: EncodeOptions | null): Uint32Array;
    /**
     * Loads a tokenizer from the contents of a `tokenizer.json`.
     *
     * @param json - The contents of a `tokenizer.json` file.
     * @returns The tokenizer.
     * @throws If `json` is not valid JSON or does not describe a tokenizer.
     */
    static from_json(json: string): Tokenizer;
    /**
     * Downloads `tokenizer.json` from a repo on the Hugging Face Hub and loads it.
     *
     * @param repoName - The id of a model repo, such as `"openai-community/gpt2"`.
     * @param options - See {@link PretrainedOptions}.
     * @returns The tokenizer.
     * @throws If the download fails, or the file does not describe a tokenizer.
     *
     * @example
     * ```ts
     * using tokenizer = await Tokenizer.from_pretrained("openai-community/gpt2");
     * using pinned = await Tokenizer.from_pretrained("openai-community/gpt2", { revision: "607a30d" });
     * using private = await Tokenizer.from_pretrained("user/private-model", { token: "hf_xxxxxxxxxxxxxxxxxxxxxxxx" });
     * ```
     */
    static from_pretrained(repo_name: string, options?: PretrainedOptions | null): Promise<Tokenizer>;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_tokenizer_free: (a: number, b: number) => void;
    readonly tokenizer_decode: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly tokenizer_decode_tokens: (a: number, b: number, c: number, d: number) => [number, number];
    readonly tokenizer_encode: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly tokenizer_from_json: (a: number, b: number) => [number, number, number];
    readonly tokenizer_from_pretrained: (a: number, b: number, c: number) => any;
    readonly wasm_bindgen_5eca2594a6d5b3cb___convert__closures_____invoke___js_sys_e375334381116972___Function_fn_wasm_bindgen_5eca2594a6d5b3cb___JsValue_____wasm_bindgen_5eca2594a6d5b3cb___sys__Undefined___js_sys_e375334381116972___Function_fn_wasm_bindgen_5eca2594a6d5b3cb___JsValue_____wasm_bindgen_5eca2594a6d5b3cb___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_5eca2594a6d5b3cb___convert__closures_____invoke___wasm_bindgen_5eca2594a6d5b3cb___JsValue__core_37ee0ce0c4cd57d5___result__Result_____wasm_bindgen_5eca2594a6d5b3cb___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_5eca2594a6d5b3cb___convert__closures_____invoke___web_sys_452f427736190391___features__gen_Response__Response__core_37ee0ce0c4cd57d5___result__Result_____wasm_bindgen_5eca2594a6d5b3cb___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
