"""Regression tests for fixed-size positional interpolation."""
import unittest
import numpy as np
import onnx
from onnx import helper as h, numpy_helper as nh, TensorProto as T
from onnx.reference import ReferenceEvaluator
from prepare_htr_pack import freeze_positional_resize, fast_cubic_resize


def model(pixel_dependent=False):
    x=h.make_tensor_value_info("x",T.FLOAT,["N",1,"H","W"])
    y=h.make_tensor_value_info("y",T.FLOAT,None)
    grid=nh.from_array(np.arange(4,dtype=np.float32).reshape(1,1,2,2),"grid")
    indices=nh.from_array(np.array([1,1,2,2],dtype=np.int64),"weights_shape")
    weights=nh.from_array(np.ones((1,1,2,2),dtype=np.float32),"weights")
    nodes=[
        h.make_node("Conv",["x","weights"],["patch"],strides=[2,2]),
        h.make_node("Shape",["patch"],["sizes"]),
        h.make_node("Resize",["x" if pixel_dependent else "grid","","","sizes"],["y"],name="/embeddings/Resize",mode="cubic",coordinate_transformation_mode="half_pixel"),
    ]
    return h.make_model(h.make_graph(nodes,"fixture",[x],[y],[grid,weights,indices]),opset_imports=[h.make_opsetid("",21)])


class SpecializationTests(unittest.TestCase):
    def test_shape_only(self):
        m=model()
        x=np.arange(36,dtype=np.float32).reshape(1,1,6,6)
        expected=ReferenceEvaluator(m).run(None,{"x":x})[0]
        freeze_positional_resize(m,list(x.shape))
        self.assertFalse(any(n.op_type=="Resize" for n in m.graph.node))
        for sample in (x,np.zeros_like(x),np.ones_like(x)):
            actual=ReferenceEvaluator(m).run(None,{"x":sample})[0]
            np.testing.assert_array_equal(expected,actual)

    def test_separable_cubic(self):
        rng=np.random.default_rng(42)
        data=rng.normal(size=(1,3,4,5)).astype(np.float32)
        for geometry,inputs in [
            (np.array([1.,1.,1.4,1.6],np.float32),["x","","g"]),
            (np.array([1,3,7,3],np.int64),["x","","","g"]),
        ]:
            for exclude in (0,1):
                node=h.make_node("Resize",inputs,["y"],mode="cubic",coordinate_transformation_mode="half_pixel",cubic_coeff_a=-0.75,exclude_outside=exclude)
                ops=[h.make_opsetid("",21)]
                graph=h.make_graph([node],"test",[],[h.make_empty_tensor_value_info("y")],[nh.from_array(data,"x"),nh.from_array(geometry,"g")])
                expected=ReferenceEvaluator(h.make_model(graph,opset_imports=ops)).run(None,{})[0]
                actual=fast_cubic_resize(node,{"x":data,"g":geometry},ops)
                np.testing.assert_allclose(actual,expected,rtol=2e-5,atol=2e-5)

    def test_reject_pixels(self):
        with self.assertRaisesRegex(ValueError,"Cannot prove constant"):
            freeze_positional_resize(model(True),[1,1,6,6])


if __name__=="__main__":
    unittest.main()
