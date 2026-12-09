from dotenv import load_dotenv
load_dotenv()

from typing import List, Sequence, Annotated
from typing_extensions import TypedDict

from langchain_core.messages import BaseMessage, HumanMessage
from langgraph.graph.message import add_messages
from langgraph.graph import START ,END, StateGraph

from chain import generate_chain , reflect_chain


REFLECT = "reflect" 
GENERATE = "generate"

class State(TypedDict):
    messages: Annotated[list[BaseMessage], add_messages]

def generation_node(state : State) -> dict:
    response = generate_chain.invoke({"messages": state["messages"]})
    return {"messages": [response]}

def reflection_node(state: State) -> dict:
    latest_tweet = state["messages"][-1].content
    response = reflect_chain.invoke(
        {"messages": [HumanMessage(content=f"Critique this tweet:\n\n{latest_tweet}")]}
    )
    return {
        "messages": [
            HumanMessage(
                content=f"Here is the critique of your previous tweet. Write ONLY one improved tweet applying this feedback:\n\n{response.content}"
            )
        ]
    }

builder = StateGraph(State)
builder.add_node(GENERATE, generation_node)
builder.add_node(REFLECT, reflection_node)

def should_continue(state: State):
    if len(state["messages"]) > 4:
        return END
    return REFLECT

builder.add_edge(START, GENERATE)

builder.add_conditional_edges(
    GENERATE,
    should_continue,
    {END: END, REFLECT: REFLECT},
)

builder.add_edge(REFLECT, GENERATE)


graph = builder.compile()
# graph.get_graph().print_ascii()
# graph.get_graph().draw_mermaid_png(output_file_path = "flow.png")

if __name__ == "__main__":
    print("Main Function running ...")

    inputs = HumanMessage(content="""
            Write a sharp, punchy tweet calling out top AI labs for excessive fear-mongering around AI existential risk. 

            Key points to hit:
            - The models currently being released pose no serious threat to national or global safety.
            - Dramatic "doomer" warnings feel like marketing hype and clout-chasing rather than genuine safety concern.
            - Labs should drop the theatrics and focus on shipping better, more reliable model releases instead.

            Tone: Direct, confident, slightly contrarian, and written for tech Twitter—avoid generic hashtags or cringe buzzwords.
            """)


    draft_num = 0
    critique_num = 0

    for step in graph.stream({"messages": [inputs]}, stream_mode="updates"):
        for node_name, update in step.items():
            msg = update["messages"][-1]
            if node_name == GENERATE:
                draft_num += 1
                print(f"\n{'=' * 20} TWEET DRAFT #{draft_num} {'=' * 20}")
            else:
                critique_num += 1
                print(f"\n{'=' * 20} REFLECTION CRITIQUE #{critique_num} {'=' * 20}")
            print(msg.content if msg.content.strip() else f"[EMPTY] {msg.additional_kwargs}")


