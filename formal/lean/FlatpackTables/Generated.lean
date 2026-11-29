/-
  AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.
  Source: packages/core/src/state/canonical-tables.ts
  Generator: scripts/export_state_tables.mjs
-/

namespace FlatpackTables

inductive SessionPhase where
  | input
  | scanning
  | preview
  | processing
  | results
  | cancelled
  | failed
  deriving DecidableEq, Repr

def allSessionPhases : List SessionPhase :=
  [.input, .scanning, .preview, .processing, .results, .cancelled, .failed]

def sessionActivePhases : List SessionPhase :=
  [.scanning, .processing]

def sessionTerminalPhases : List SessionPhase :=
  [.results, .cancelled, .failed]

def sessionCanTransition (fromState toState : SessionPhase) : Bool :=
  match fromState, toState with
  | .input, .scanning => true
  | .scanning, .preview => true
  | .scanning, .cancelled => true
  | .scanning, .failed => true
  | .scanning, .input => true
  | .preview, .processing => true
  | .preview, .scanning => true
  | .preview, .input => true
  | .preview, .cancelled => true
  | .processing, .results => true
  | .processing, .cancelled => true
  | .processing, .failed => true
  | .results, .input => true
  | .results, .scanning => true
  | .cancelled, .input => true
  | .cancelled, .preview => true
  | .cancelled, .processing => true
  | .cancelled, .scanning => true
  | .failed, .input => true
  | .failed, .preview => true
  | .failed, .processing => true
  | .failed, .scanning => true
  | _, _ => false

inductive PipelineStage where
  | idle
  | scanning
  | analyzing
  | planning
  | processing
  | writing
  | complete
  | error
  | cancelled
  deriving DecidableEq, Repr

def allPipelineStages : List PipelineStage :=
  [.idle, .scanning, .analyzing, .planning, .processing, .writing, .complete, .error, .cancelled]

def pipelineActiveStages : List PipelineStage :=
  [.scanning, .analyzing, .planning, .processing, .writing]

def pipelineTerminalStages : List PipelineStage :=
  [.complete, .error, .cancelled]

def pipelineCanTransition (fromState toState : PipelineStage) : Bool :=
  match fromState, toState with
  | .idle, .scanning => true
  | .idle, .analyzing => true
  | .idle, .processing => true
  | .idle, .cancelled => true
  | .scanning, .analyzing => true
  | .scanning, .planning => true
  | .scanning, .processing => true
  | .scanning, .writing => true
  | .scanning, .complete => true
  | .scanning, .error => true
  | .scanning, .cancelled => true
  | .analyzing, .planning => true
  | .analyzing, .processing => true
  | .analyzing, .writing => true
  | .analyzing, .complete => true
  | .analyzing, .error => true
  | .analyzing, .cancelled => true
  | .planning, .processing => true
  | .planning, .writing => true
  | .planning, .complete => true
  | .planning, .error => true
  | .planning, .cancelled => true
  | .processing, .writing => true
  | .processing, .complete => true
  | .processing, .error => true
  | .processing, .cancelled => true
  | .writing, .complete => true
  | .writing, .error => true
  | .writing, .cancelled => true
  | .complete, .idle => true
  | .complete, .scanning => true
  | .error, .idle => true
  | .error, .scanning => true
  | .cancelled, .idle => true
  | .cancelled, .scanning => true
  | _, _ => false

inductive NotebookTier where
  | free
  | pro
  deriving DecidableEq, Repr

def allNotebookTiers : List NotebookTier :=
  [.free, .pro]

structure TierLimitSpec where
  maxSources : Nat
  maxWordsPerSource : Nat
  maxFileSizePerSource : Nat
  deriving DecidableEq, Repr

def tierLimits : NotebookTier → TierLimitSpec
  | .free => { maxSources := 50, maxWordsPerSource := 500000, maxFileSizePerSource := 209715200 }
  | .pro => { maxSources := 300, maxWordsPerSource := 500000, maxFileSizePerSource := 209715200 }

structure ProcessingLimitsSpec where
  chunkThreshold : Nat
  defaultSoftWarning : Nat
  webMaxFileSize : Nat
  minChunkWords : Nat
  chunkOverlapWords : Nat
  maxDirectoryDepth : Nat
  maxFilesPerBundle : Nat
  targetBundleSize : Nat
  maxFilenameBytes : Nat
  maxCharsPerChunk : Nat
  deriving DecidableEq, Repr

def processingLimits : ProcessingLimitsSpec := {
  chunkThreshold := 450000
  defaultSoftWarning := 200000
  webMaxFileSize := 524288000
  minChunkWords := 1000
  chunkOverlapWords := 100
  maxDirectoryDepth := 50
  maxFilesPerBundle := 100
  targetBundleSize := 50000
  maxFilenameBytes := 255
  maxCharsPerChunk := 4500000
}

structure ZipSafetyLimitsSpec where
  maxArchiveBytes : Nat
  maxEntries : Nat
  maxEntryUncompressedBytes : Nat
  maxTotalUncompressedBytes : Nat
  maxCompressionRatio : Nat
  ratioCheckMinBytes : Nat
  deriving DecidableEq, Repr

def zipSafetyLimits : ZipSafetyLimitsSpec := {
  maxArchiveBytes := 209715200
  maxEntries := 2000
  maxEntryUncompressedBytes := 52428800
  maxTotalUncompressedBytes := 268435456
  maxCompressionRatio := 100
  ratioCheckMinBytes := 1048576
}

inductive FileTier where
  | passthrough
  | conversion
  | ocr
  | unsupported
  deriving DecidableEq, Repr

def allFileTiers : List FileTier :=
  [.passthrough, .conversion, .ocr, .unsupported]

inductive FileAction where
  | keep
  | convert
  | chunk
  | merge
  | ocr
  | skip
  | fail
  deriving DecidableEq, Repr

def allFileActions : List FileAction :=
  [.keep, .convert, .chunk, .merge, .ocr, .skip, .fail]

inductive ConverterKind where
  | text
  | pdf
  | docx
  | xlsx
  | pptx
  | html
  | rtf
  | epub
  | ocr
  deriving DecidableEq, Repr

def allConverterKinds : List ConverterKind :=
  [.text, .pdf, .docx, .xlsx, .pptx, .html, .rtf, .epub, .ocr]

def fileTierDefaultAction : FileTier → FileAction
  | .passthrough => .keep
  | .conversion => .convert
  | .ocr => .ocr
  | .unsupported => .fail

structure ExtensionPolicyEntry where
  extension : String
  tier : FileTier
  converter : ConverterKind
  isCode : Bool
  isData : Bool
  deriving DecidableEq, Repr

def extensionPolicyEntries : List ExtensionPolicyEntry := [
  { extension := "txt", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "md", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "mdx", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "json", tier := .passthrough, converter := .text, isCode := false, isData := true },
  { extension := "yaml", tier := .passthrough, converter := .text, isCode := false, isData := true },
  { extension := "yml", tier := .passthrough, converter := .text, isCode := false, isData := true },
  { extension := "xml", tier := .passthrough, converter := .text, isCode := false, isData := true },
  { extension := "csv", tier := .passthrough, converter := .text, isCode := false, isData := true },
  { extension := "tsv", tier := .passthrough, converter := .text, isCode := false, isData := true },
  { extension := "ini", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "toml", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "env", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "conf", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "cfg", tier := .passthrough, converter := .text, isCode := false, isData := false },
  { extension := "py", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "js", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "ts", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "jsx", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "tsx", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "go", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "rs", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "java", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "c", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "cpp", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "h", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "hpp", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "rb", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "php", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "swift", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "kt", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "sql", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "sh", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "bash", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "zsh", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "ps1", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "r", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "scala", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "lua", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "pl", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "m", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "css", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "scss", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "sass", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "less", tier := .passthrough, converter := .text, isCode := true, isData := false },
  { extension := "pdf", tier := .conversion, converter := .pdf, isCode := false, isData := false },
  { extension := "docx", tier := .conversion, converter := .docx, isCode := false, isData := false },
  { extension := "doc", tier := .conversion, converter := .docx, isCode := false, isData := false },
  { extension := "xlsx", tier := .conversion, converter := .xlsx, isCode := false, isData := false },
  { extension := "xls", tier := .conversion, converter := .xlsx, isCode := false, isData := false },
  { extension := "pptx", tier := .conversion, converter := .pptx, isCode := false, isData := false },
  { extension := "ppt", tier := .conversion, converter := .pptx, isCode := false, isData := false },
  { extension := "html", tier := .conversion, converter := .html, isCode := false, isData := false },
  { extension := "htm", tier := .conversion, converter := .html, isCode := false, isData := false },
  { extension := "rtf", tier := .conversion, converter := .rtf, isCode := false, isData := false },
  { extension := "epub", tier := .conversion, converter := .epub, isCode := false, isData := false },
  { extension := "png", tier := .ocr, converter := .ocr, isCode := false, isData := false },
  { extension := "jpg", tier := .ocr, converter := .ocr, isCode := false, isData := false },
  { extension := "jpeg", tier := .ocr, converter := .ocr, isCode := false, isData := false },
  { extension := "gif", tier := .ocr, converter := .ocr, isCode := false, isData := false },
  { extension := "webp", tier := .ocr, converter := .ocr, isCode := false, isData := false },
  { extension := "tiff", tier := .ocr, converter := .ocr, isCode := false, isData := false },
  { extension := "tif", tier := .ocr, converter := .ocr, isCode := false, isData := false },
  { extension := "bmp", tier := .ocr, converter := .ocr, isCode := false, isData := false },
]

def binaryUnsupportedExtensions : List String := [
  "exe", "dll", "so", "dylib", "bin", "o", "obj", "class", "pyc", "pyo", "wasm", "zip", "tar", "gz", "rar", "7z", "iso", "dmg", "mp3", "wav", "m4a", "ogg", "flac", "mp4", "mov", "avi", "mkv", "webm"
]

inductive FlatpackErrorCode where
  | fileNotFound
  | permissionDenied
  | diskFull
  | pathTooLong
  | conversionFailed
  | encodingError
  | copyProtected
  | corruptedFile
  | unsupportedFormat
  | ocrFailed
  | chunkFailed
  | mergeFailed
  | exceedsWordLimit
  | exceedsSizeLimit
  | exceedsSourceLimit
  | outOfMemory
  | timeout
  | unknown
  deriving DecidableEq, Repr

def allErrorCodes : List FlatpackErrorCode :=
  [.fileNotFound, .permissionDenied, .diskFull, .pathTooLong, .conversionFailed, .encodingError, .copyProtected, .corruptedFile, .unsupportedFormat, .ocrFailed, .chunkFailed, .mergeFailed, .exceedsWordLimit, .exceedsSizeLimit, .exceedsSourceLimit, .outOfMemory, .timeout, .unknown]

inductive ErrorSeverity where
  | warning
  | error
  | critical
  deriving DecidableEq, Repr

def allErrorSeverities : List ErrorSeverity :=
  [.warning, .error, .critical]

inductive ErrorAction where
  | skip
  | retry
  | abort
  deriving DecidableEq, Repr

def allErrorActions : List ErrorAction :=
  [.skip, .retry, .abort]

structure ErrorPolicySpec where
  defaultSeverity : ErrorSeverity
  recoverable : Bool
  fatal : Bool
  suggestedActions : List ErrorAction
  deriving DecidableEq, Repr

def errorPolicy : FlatpackErrorCode → ErrorPolicySpec
  | .fileNotFound => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry] }
  | .permissionDenied => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry] }
  | .diskFull => { defaultSeverity := .critical, recoverable := false, fatal := true, suggestedActions := [.abort] }
  | .pathTooLong => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry, .abort] }
  | .conversionFailed => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry] }
  | .encodingError => { defaultSeverity := .warning, recoverable := true, fatal := false, suggestedActions := [.skip, .retry] }
  | .copyProtected => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip] }
  | .corruptedFile => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip] }
  | .unsupportedFormat => { defaultSeverity := .warning, recoverable := true, fatal := false, suggestedActions := [.skip] }
  | .ocrFailed => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry] }
  | .chunkFailed => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry, .abort] }
  | .mergeFailed => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry, .abort] }
  | .exceedsWordLimit => { defaultSeverity := .warning, recoverable := true, fatal := false, suggestedActions := [.skip, .retry, .abort] }
  | .exceedsSizeLimit => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .abort] }
  | .exceedsSourceLimit => { defaultSeverity := .warning, recoverable := true, fatal := false, suggestedActions := [.skip, .abort] }
  | .outOfMemory => { defaultSeverity := .critical, recoverable := false, fatal := true, suggestedActions := [.abort] }
  | .timeout => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry] }
  | .unknown => { defaultSeverity := .error, recoverable := true, fatal := false, suggestedActions := [.skip, .retry, .abort] }

end FlatpackTables
