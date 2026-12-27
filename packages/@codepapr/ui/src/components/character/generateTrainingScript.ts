import { useAgentStore } from '../../store/agentStore';
import { runCachedModelRequest } from '../../utils/cachedModelRequest';
import { buildProviderInstance } from '../../store/internals/providerFactory';
import { resolveProviderName } from '../../store/internals/settingsNormalizer';
import type { CharacterProfile } from '../../utils/characterTypes';

type LangCode = 'all_zh' | 'all_yue' | 'en' | 'all_ja' | 'all_ko' | 'zh' | 'ja' | 'auto';
const LANG_CONFIG: Record<LangCode, { name: string; instruction: string }> = {
  all_zh:  { name: '中文',   instruction: '生成中文独白或对话文本，每句以。！？结尾。' },
  all_yue: { name: '粤语',   instruction: '用粤语（广东话）生成独白或对话文本，使用口语化粤语表达。每句以。！？结尾。' },
  en:      { name: '英语',   instruction: 'Generate monologue or dialogue text in English. Use ". ! ?" as sentence endings.' },
  all_ja:  { name: '日语',   instruction: '日本語で会話または独白のテキストを生成してください。句読点は「。」「！」「？」を使用すること。' },
  all_ko:  { name: '韩语',   instruction: '한국어로 대사 또는 독백 텍스트를 생성해 주세요. 문장 부호는 "." "!" "?" 를 사용하세요.' },
  zh:      { name: '中英混合', instruction: '生成中英文混合的独白或对话文本，自然穿插中文和英文。' },
  ja:      { name: '日英混合', instruction: '日本語と英語を自然に混ぜた会話または独白のテキストを生成してください。' },
  auto:    { name: '多语种混合', instruction: '生成多语种自然混合的文本，可以包含中文、英文、日语等多种语言的自然转换。' },
};

export function sameTrainingSource(a: CharacterProfile, b: CharacterProfile): boolean {
  return a.id === b.id && a.name === b.name && a.personality === b.personality
    && a.description === b.description && a.scenario === b.scenario
    && a.voice?.referenceSamplePath === b.voice?.referenceSamplePath
    && a.voice?.referenceText === b.voice?.referenceText
    && a.voice?.referenceTextLanguage === b.voice?.referenceTextLanguage
    && a.voice?.trainingLanguage === b.voice?.trainingLanguage;
}

export async function generateTrainingScript(character: CharacterProfile, language: string): Promise<string> {
  const { settings } = useAgentStore.getState();
  const provider = buildProviderInstance(settings);
  const providerName = resolveProviderName(settings);
  const name = character.name || (language.startsWith('ja') || language === 'all_ja' ? 'キャラクター' : language.startsWith('ko') || language === 'all_ko' ? '캐릭터' : '角色');
  const personality = character.personality || '';
  const description = character.description || '';
  const scenario = character.scenario || '';

  const langEntry = LANG_CONFIG[language as LangCode] ?? LANG_CONFIG.all_zh;
  const langName = langEntry.name;
  const langInstruction = langEntry.instruction;

  const isCJK = language.startsWith('all_zh') || language === 'zh'
    || language.startsWith('all_yue') || language === 'yue'
    || language.startsWith('all_ja') || language === 'ja'
    || language.startsWith('all_ko') || language === 'ko';

  const systemPrompt = isCJK
    ? `你是一个剧本写手。根据角色的设定生成一段训练语音用的文本（约500字）。`
    : `You are a scriptwriter. Generate a training script (~500 characters) for voice synthesis based on the character's profile.`;

  const userPrompt = isCJK
    ? `角色名称：${name}
性格：${personality}
描述：${description}
场景：${scenario}

请用该角色的口吻和风格，生成一段约500字的${langName}独白或对话文本，用于语音合成训练。
要求：
- 完全贴合角色性格和说话风格
- 覆盖丰富的音素和语调变化
- 包含陈述句、疑问句、感叹句
- ${langInstruction}
- 大约20句话
- 只输出文本，不要任何解释`
    : `Character name: ${name}
Personality: ${personality}
Description: ${description}
Scenario: ${scenario}

Generate a ~500-character ${langName} monologue or dialogue in the character's voice and style for voice synthesis training.
Requirements:
- Fully match the character's personality and speaking style
- Cover a wide range of phonemes and intonation
- Include declarative, interrogative, and exclamatory sentences
- ${langInstruction}
- About 20 sentences
- Output text only, no explanations`;

  const result = await runCachedModelRequest({
    provider,
    providerName,
    model: settings.model,
    systemPrompt,
    userPrompt,
    temperature: 0.8,
    maxTokens: 2048,
    thinking: { type: 'disabled' },
  });

  return result.response.choices[0]?.message.content || '';
}
