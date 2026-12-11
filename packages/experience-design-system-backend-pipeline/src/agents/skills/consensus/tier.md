# Disagreement tiering
Return {"hypotheses":[{"disagreementIds":["<exact requested id>"],"hypothesis":"<claim>","tier":"factual"|"interpretive","tierReason":"<reason>"}]}.
Cover every requested disagreement exactly once. Preserve IDs; do not combine source entities by name.
Factual claims can be established by declared/enforced source evidence; interpretation/modeling choices remain interpretive.
Optional gatedOn:"category" is a recorded dependency only, never an executable gate.

For unresolved semantic claims, optionally add questionRequests:[{kind:"text-authorability"|"application-state-dependence"|"open-domain-authorability",reason:"<narrow premise>",conditions:[]}]. Ask only a relevant question the supplied source/consumer evidence may settle before debate. Declared type/category disputes are inputs to reasoning, not instructions to ask every kind; names/framework/type spelling and representation capability are not semantic evidence. Component-level claims may request application-state-dependence only. Factual verification still runs, and questions for already settled claim paths are withheld.
Every claim grouped under an input authorability request must carry an exact member. Split component-level claims into their own hypothesis before attaching text-authorability or open-domain-authorability requests to input claims, preserving every assigned ID exactly once. Repair any preflight subject diagnostic and validate the complete output again inside this invocation.
