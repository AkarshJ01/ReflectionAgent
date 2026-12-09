from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_ollama import ChatOllama


reflectionPrompt = ChatPromptTemplate.from_messages(
    [
        (
            "system",
            "You are a viral Twitter influencer grading a tweet. "
            "Give a concise critique in 3-5 short bullet points covering what it can improve in the hook, length, virality, and style. "
            "Do not rewrite the tweet yourself.",
        ),
        MessagesPlaceholder(variable_name="messages")
    ]
)

generationPrompt = ChatPromptTemplate.from_messages(
    [
        (
            "system",
            "You are a viral Twitter influencer tasked to write excellent Twitter posts. "
            "Generate the best tweet possible for the user's request. "
            "If the user provides critique, respond ONLY with a single revised tweet—no intro, no commentary.",
        ),
        MessagesPlaceholder (variable_name = "messages")
    ]
)

llm = ChatOllama(model="gemma4:12b-it-q4_K_M", temperature=0.7, num_ctx=3072 )
generate_chain = generationPrompt| llm
reflect_chain = reflectionPrompt | llm
