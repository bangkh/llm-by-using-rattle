// Rule-based router of the reference core. core/router must agree on fixtures/router.tsv.
const RULES: [string, RegExp][] = [
  ["coding", /```|\b(function|class|def|import|error|exception|bug|stack ?trace|compile|regex|sql)\b|코드|함수|에러|오류|버그|컴파일|디버그|프로그래밍/i],
  ["writing", /작성|써 ?줘|글을|요약|번역|이메일|메일|문장|교정|보고서|자기소개/],
  ["analysis", /분석|비교|장단점|왜|원인|추론|계산|증명|전략/],
];

export function categorize(text: string) {
  for (const [cat, re] of RULES) if (re.test(text)) return cat;
  return "chat";
}
