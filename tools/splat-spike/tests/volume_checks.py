# User intent: prove render_views --no-volumes removes fog but not surfaces (a glass sphere with absorption stays) in headless Blender.
# Run: blender -b --factory-startup --python volume_checks.py   (prints one JSON line "RESULT {...}")

import os, re
import bpy
src=open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "render_views.py")).read()
m=re.search(r"def mute_volumes.*?    return out\n", src, re.S)
exec(m.group(0))
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene
def mk(name, loc):
    bpy.ops.mesh.primitive_cube_add(location=loc); o=bpy.context.active_object; o.name=name; return o
fog=mk("Fog",(0,0,0)); glass=mk("Glass",(3,0,0)); plain=mk("Plain",(6,0,0))
mf=bpy.data.materials.new("F"); mf.use_nodes=True; nt=mf.node_tree
for n in list(nt.nodes):
    if n.type=="BSDF_PRINCIPLED": nt.nodes.remove(n)
out=[n for n in nt.nodes if n.type=="OUTPUT_MATERIAL"][0]
pv=nt.nodes.new("ShaderNodeVolumePrincipled"); nt.links.new(pv.outputs[0], out.inputs["Volume"])
fog.data.materials.append(mf)
mg=bpy.data.materials.new("G"); mg.use_nodes=True; nt=mg.node_tree
out=[n for n in nt.nodes if n.type=="OUTPUT_MATERIAL"][0]
gl=nt.nodes.new("ShaderNodeBsdfGlass"); nt.links.new(gl.outputs[0], out.inputs["Surface"])
ab=nt.nodes.new("ShaderNodeVolumeAbsorption"); nt.links.new(ab.outputs[0], out.inputs["Volume"])
glass.data.materials.append(mg)
plain.data.materials.append(bpy.data.materials.new("S"))
sc.world=bpy.data.worlds.new("W"); sc.world.use_nodes=True
wn=sc.world.node_tree; wo=[n for n in wn.nodes if n.type=="OUTPUT_WORLD"][0]
ws=wn.nodes.new("ShaderNodeVolumeScatter"); wn.links.new(ws.outputs[0], wo.inputs["Volume"])
r=mute_volumes(sc)
print("RESULT " + __import__("json").dumps({"r": r, "fog_hidden": fog.hide_render, "glass_hidden": glass.hide_render, "plain_hidden": plain.hide_render,
  "glass_volume_linked": mg.node_tree.nodes["Material Output"].inputs["Volume"].is_linked,
  "glass_surface_linked": mg.node_tree.nodes["Material Output"].inputs["Surface"].is_linked, "world_volume_linked": wo.inputs["Volume"].is_linked}))
